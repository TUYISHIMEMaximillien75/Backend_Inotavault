import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  GroqKeySlot,
  GroqKeyState,
  ModelUsageEntry,
} from './entities/groq-key-state.entity';

export interface GroqChatOptions {
  messages: { role: string; content: string }[];
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  responseFormatJson?: boolean;
  label?: string;
}

export interface GroqChatResult {
  content: string;
  model: string;
  slot: GroqKeySlot;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface GroqSlotStatus {
  slot: GroqKeySlot;
  configured: boolean;
  maskedKey: string;
  isActive: boolean;
  requestsCount: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  rateLimitHits: number;
  remainingTokens: number | null;
  limitTokens: number | null;
  remainingRequests: number | null;
  limitRequests: number | null;
  resetTokensRaw: string | null;
  resetAt: string | null;
  lastStatusCode: number | null;
  lastModel: string | null;
  lastError: string | null;
  lastUsedAt: string | null;
  modelUsage: Record<string, ModelUsageEntry>;
}

const CONFIG_ROW_ID = '__config__';

@Injectable()
export class GroqService implements OnModuleInit {
  private readonly logger = new Logger(GroqService.name);
  private activeSlot: GroqKeySlot = 'primary';
  private states = new Map<GroqKeySlot, GroqKeyState>();
  private modelCooldowns = new Map<string, number>();
  private configRow: GroqKeyState | null = null;
  private initialized = false;

  constructor(
    @InjectRepository(GroqKeyState)
    private readonly stateRepo: Repository<GroqKeyState>,
  ) {}

  async onModuleInit() {
    await this.ensureInitialized();
  }

  private async ensureInitialized() {
    if (this.initialized) return;
    this.initialized = true;

    try {
      let cfg = await this.stateRepo.findOne({ where: { slot: CONFIG_ROW_ID } });
      if (!cfg) {
        cfg = this.stateRepo.create({
          slot: CONFIG_ROW_ID,
          activeSlot: 'primary',
          modelUsage: {},
        });
        cfg = await this.stateRepo.save(cfg);
      }
      this.configRow = cfg;
      this.activeSlot = cfg.activeSlot === 'backup' ? 'backup' : 'primary';

      for (const slot of ['primary', 'backup'] as GroqKeySlot[]) {
        let row = await this.stateRepo.findOne({ where: { slot } });
        if (!row) {
          row = this.stateRepo.create({
            slot,
            activeSlot: this.activeSlot,
            modelUsage: {},
          });
          row = await this.stateRepo.save(row);
        }
        this.states.set(slot, row);
      }
    } catch (err: any) {
      this.logger.warn(
        `Could not initialize GroqKeyState from DB (using memory): ${err?.message || err}`,
      );
    }
  }

  private getKey(slot: GroqKeySlot): string {
    return slot === 'primary'
      ? (process.env.GROQ_API_KEY || '').trim()
      : (process.env.GROQ_BACKUP_API_KEY || '').trim();
  }

  private maskKey(key: string): string {
    if (!key) return 'Not configured';
    if (key.length <= 12) return `${key.slice(0, 4)}...`;
    return `${key.slice(0, 8)}...${key.slice(-4)}`;
  }

  private getModelsToTry(): string[] {
    const primaryModel = (process.env.GROQ_MODEL || '').trim() || 'qwen/qwen3.8-27b';
    return [...new Set([primaryModel, 'openai/gpt-oss-20b'])];
  }

  private getOrderedSlots(): GroqKeySlot[] {
    const first: GroqKeySlot = this.activeSlot === 'backup' ? 'backup' : 'primary';
    const second: GroqKeySlot = first === 'primary' ? 'backup' : 'primary';
    return [first, second].filter((slot) => Boolean(this.getKey(slot)));
  }

  private getOrCreateMemoryState(slot: GroqKeySlot): GroqKeyState {
    let row = this.states.get(slot);
    if (!row) {
      row = this.stateRepo.create({
        slot,
        activeSlot: this.activeSlot,
        requestsCount: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        rateLimitHits: 0,
        autoFailoverCount: 0,
        remainingTokens: null,
        limitTokens: null,
        remainingRequests: null,
        limitRequests: null,
        resetTokensRaw: null,
        resetAt: null,
        lastStatusCode: null,
        lastModel: null,
        lastError: null,
        lastUsedAt: null,
        modelUsage: {},
      });
      this.states.set(slot, row);
    }
    if (!row.modelUsage || typeof row.modelUsage !== 'object') {
      row.modelUsage = {};
    }
    return row;
  }

  private parseDurationToMs(raw: string | null | undefined): number | null {
    if (!raw) return null;
    const s = raw.trim().toLowerCase();
    // Numeric seconds (e.g. Retry-After: "45")
    if (/^\d+(\.\d+)?$/.test(s)) {
      return Math.round(parseFloat(s) * 1000);
    }
    // Compound duration (e.g. "2h3m14.5s", "14m22s", "500ms")
    let totalMs = 0;
    let matched = false;
    const regex = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(s)) !== null) {
      matched = true;
      const val = parseFloat(m[1]);
      const unit = m[2];
      if (unit === 'ms') totalMs += val;
      else if (unit === 's') totalMs += val * 1000;
      else if (unit === 'm') totalMs += val * 60_000;
      else if (unit === 'h') totalMs += val * 3_600_000;
    }
    return matched ? Math.round(totalMs) : null;
  }

  private extractResetFromBody(errText: string): { raw: string | null; resetAt: Date | null } {
    const m = errText.match(/try again in\s+([0-9a-z.]+)/i);
    if (!m?.[1]) return { raw: null, resetAt: null };
    const raw = m[1];
    const ms = this.parseDurationToMs(raw);
    return {
      raw,
      resetAt: ms !== null ? new Date(Date.now() + ms) : null,
    };
  }

  private parseHeaderInt(headers: Headers, name: string): number | null {
    const val = headers.get(name);
    if (val === null || val === undefined || val === '') return null;
    const n = parseInt(val, 10);
    return Number.isFinite(n) ? n : null;
  }

  private recordHeaders(
    row: GroqKeyState,
    modelEntry: ModelUsageEntry,
    headers: Headers,
  ) {
    const remTok = this.parseHeaderInt(headers, 'x-ratelimit-remaining-tokens');
    const limTok = this.parseHeaderInt(headers, 'x-ratelimit-limit-tokens');
    const remReq = this.parseHeaderInt(headers, 'x-ratelimit-remaining-requests');
    const limReq = this.parseHeaderInt(headers, 'x-ratelimit-limit-requests');
    const resetTokRaw =
      headers.get('x-ratelimit-reset-tokens') ||
      headers.get('retry-after') ||
      null;

    if (remTok !== null) {
      row.remainingTokens = remTok;
      modelEntry.remainingTokens = remTok;
    }
    if (limTok !== null) {
      row.limitTokens = limTok;
      modelEntry.limitTokens = limTok;
    }
    if (remReq !== null) {
      row.remainingRequests = remReq;
      modelEntry.remainingRequests = remReq;
    }
    if (limReq !== null) {
      row.limitRequests = limReq;
      modelEntry.limitRequests = limReq;
    }
    if (resetTokRaw) {
      const ms = this.parseDurationToMs(resetTokRaw);
      row.resetTokensRaw = resetTokRaw;
      modelEntry.resetTokensRaw = resetTokRaw;
      if (ms !== null) {
        const dt = new Date(Date.now() + ms);
        row.resetAt = dt;
        modelEntry.resetAt = dt.toISOString();
      }
    }
  }

  private getModelEntry(row: GroqKeyState, model: string): ModelUsageEntry {
    const existing = row.modelUsage[model];
    if (existing) return existing;
    const fresh: ModelUsageEntry = {
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      rateLimitHits: 0,
      remainingTokens: null,
      limitTokens: null,
      remainingRequests: null,
      limitRequests: null,
      resetTokensRaw: null,
      resetAt: null,
      lastError: null,
      lastUsedAt: null,
    };
    row.modelUsage[model] = fresh;
    return fresh;
  }

  private async persistState(row: GroqKeyState) {
    try {
      await this.stateRepo.save(row);
    } catch (err: any) {
      this.logger.warn(`Failed to persist GroqKeyState (${row.slot}): ${err?.message || err}`);
    }
  }

  /**
   * Execute a Groq chat completion with automatic failover from active key -> backup key
   * when rate-limited (429) or unauthorized (401/403), while tracking token usage & reset times.
   */
  async chat(options: GroqChatOptions): Promise<GroqChatResult | null> {
    await this.ensureInitialized();

    const slots = this.getOrderedSlots();
    if (slots.length === 0) return null;

    const models = this.getModelsToTry();
    const timeoutMs = options.timeoutMs ?? 10000;
    const label = options.label || 'Groq';
    let failedFirstSlot = false;

    for (let sIdx = 0; sIdx < slots.length; sIdx++) {
      const slot = slots[sIdx];
      const apiKey = this.getKey(slot);
      const row = this.getOrCreateMemoryState(slot);

      let slotRateLimitedCount = 0;

      for (const model of models) {
        const cooldownKey = `${slot}:${model}`;
        const cooldownUntil = this.modelCooldowns.get(cooldownKey) || 0;
        if (cooldownUntil > Date.now()) {
          continue;
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const modelEntry = this.getModelEntry(row, model);

        try {
          const body: Record<string, any> = {
            model,
            temperature: options.temperature ?? 0.2,
            max_tokens: options.maxTokens ?? 550,
            messages: options.messages,
          };
          if (options.responseFormatJson !== false) {
            body.response_format = { type: 'json_object' };
          }

          const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: controller.signal,
          });

          const now = new Date();
          row.lastUsedAt = now;
          row.lastModel = model;
          row.lastStatusCode = res.status;
          modelEntry.lastUsedAt = now.toISOString();
          this.recordHeaders(row, modelEntry, res.headers);

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const compactErr = errText.slice(0, 260);
            row.lastError = `${res.status} (${model}): ${compactErr}`;
            modelEntry.lastError = `${res.status}: ${compactErr}`;

            if (res.status === 429) {
              row.rateLimitHits = (row.rateLimitHits || 0) + 1;
              modelEntry.rateLimitHits = (modelEntry.rateLimitHits || 0) + 1;
              slotRateLimitedCount++;

              const bodyReset = this.extractResetFromBody(errText);
              if (bodyReset.raw) {
                row.resetTokensRaw = bodyReset.raw;
                modelEntry.resetTokensRaw = bodyReset.raw;
              }
              if (bodyReset.resetAt) {
                row.resetAt = bodyReset.resetAt;
                modelEntry.resetAt = bodyReset.resetAt.toISOString();
                // Skip retrying this rate-limited model until its reset window (capped at 30 min)
                const coolMs = Math.min(
                  Math.max(15_000, bodyReset.resetAt.getTime() - Date.now()),
                  30 * 60_000,
                );
                this.modelCooldowns.set(`${slot}:${model}`, Date.now() + coolMs);
              } else {
                this.modelCooldowns.set(`${slot}:${model}`, Date.now() + 60_000);
              }
            }

            this.logger.warn(
              `${label} [${slot}] (${model}) ${res.status}: ${errText.slice(0, 180)}`,
            );
            await this.persistState(row);

            // Invalid/revoked key — immediately try backup key
            if (res.status === 401 || res.status === 403) {
              break;
            }
            continue;
          }

          const data: any = await res.json();
          const content = data?.choices?.[0]?.message?.content;
          if (typeof content !== 'string' || !content.trim()) {
            await this.persistState(row);
            continue;
          }

          const promptTokens = Number(data?.usage?.prompt_tokens) || 0;
          const completionTokens = Number(data?.usage?.completion_tokens) || 0;
          const totalTokens =
            Number(data?.usage?.total_tokens) || promptTokens + completionTokens;

          row.requestsCount = (row.requestsCount || 0) + 1;
          row.promptTokens = (row.promptTokens || 0) + promptTokens;
          row.completionTokens = (row.completionTokens || 0) + completionTokens;
          row.totalTokens = (row.totalTokens || 0) + totalTokens;
          row.lastError = null;

          modelEntry.requests = (modelEntry.requests || 0) + 1;
          modelEntry.promptTokens = (modelEntry.promptTokens || 0) + promptTokens;
          modelEntry.completionTokens =
            (modelEntry.completionTokens || 0) + completionTokens;
          modelEntry.totalTokens = (modelEntry.totalTokens || 0) + totalTokens;
          modelEntry.lastError = null;

          if (failedFirstSlot && sIdx > 0) {
            row.autoFailoverCount = (row.autoFailoverCount || 0) + 1;
            this.logger.log(
              `${label} automatically failed over to [${slot}] key (${model}).`,
            );
          }

          await this.persistState(row);

          return {
            content,
            model,
            slot,
            usage: { promptTokens, completionTokens, totalTokens },
          };
        } catch (err: any) {
          row.lastError = `${model}: ${err?.message || err}`;
          modelEntry.lastError = String(err?.message || err);
          this.logger.warn(`${label} [${slot}] (${model}) failed: ${err?.message || err}`);
          await this.persistState(row);
        } finally {
          clearTimeout(timer);
        }
      }

      if (sIdx === 0 && (slotRateLimitedCount > 0 || true)) {
        failedFirstSlot = true;
      }
    }

    return null;
  }

  /** Convenience helper that calls Groq and parses JSON safely. */
  async chatJson<T = any>(options: GroqChatOptions): Promise<{
    data: T;
    model: string;
    slot: GroqKeySlot;
    usage: GroqChatResult['usage'];
  } | null> {
    const res = await this.chat({ ...options, responseFormatJson: true });
    if (!res) return null;
    try {
      const data = JSON.parse(res.content) as T;
      return { data, model: res.model, slot: res.slot, usage: res.usage };
    } catch (err: any) {
      this.logger.warn(
        `${options.label || 'Groq'} JSON parse failed (${res.model}): ${err?.message || err}`,
      );
      return null;
    }
  }

  // ═══════════════════ ADMIN MANAGEMENT ═══════════════════

  async getStatus() {
    await this.ensureInitialized();

    const buildSlot = (slot: GroqKeySlot): GroqSlotStatus => {
      const key = this.getKey(slot);
      const row = this.getOrCreateMemoryState(slot);
      return {
        slot,
        configured: Boolean(key),
        maskedKey: this.maskKey(key),
        isActive: this.activeSlot === slot,
        requestsCount: row.requestsCount || 0,
        promptTokens: row.promptTokens || 0,
        completionTokens: row.completionTokens || 0,
        totalTokens: row.totalTokens || 0,
        rateLimitHits: row.rateLimitHits || 0,
        remainingTokens: row.remainingTokens ?? null,
        limitTokens: row.limitTokens ?? null,
        remainingRequests: row.remainingRequests ?? null,
        limitRequests: row.limitRequests ?? null,
        resetTokensRaw: row.resetTokensRaw || null,
        resetAt: row.resetAt ? new Date(row.resetAt).toISOString() : null,
        lastStatusCode: row.lastStatusCode ?? null,
        lastModel: row.lastModel || null,
        lastError: row.lastError || null,
        lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
        modelUsage: row.modelUsage || {},
      };
    };

    const primary = buildSlot('primary');
    const backup = buildSlot('backup');

    return {
      activeSlot: this.activeSlot,
      configuredModel: (process.env.GROQ_MODEL || '').trim() || 'qwen/qwen3.8-27b',
      fallbackModel: 'openai/gpt-oss-20b',
      totalFailovers:
        (this.states.get('primary')?.autoFailoverCount || 0) +
        (this.states.get('backup')?.autoFailoverCount || 0),
      slots: [primary, backup],
    };
  }

  async swapActiveSlot(targetSlot?: GroqKeySlot) {
    await this.ensureInitialized();

    const next: GroqKeySlot =
      targetSlot === 'primary' || targetSlot === 'backup'
        ? targetSlot
        : this.activeSlot === 'primary'
          ? 'backup'
          : 'primary';

    if (!this.getKey(next)) {
      throw new Error(`Cannot switch to "${next}" key because it is not configured in .env.`);
    }

    this.activeSlot = next;
    try {
      if (!this.configRow) {
        this.configRow = this.stateRepo.create({
          slot: CONFIG_ROW_ID,
          activeSlot: next,
          modelUsage: {},
        });
      } else {
        this.configRow.activeSlot = next;
      }
      await this.stateRepo.save(this.configRow);
    } catch (err: any) {
      this.logger.warn(`Failed to save active Groq slot: ${err?.message || err}`);
    }

    this.logger.log(`Admin switched active Groq API key to [${next}].`);
    return this.getStatus();
  }

  async testSlot(slot: GroqKeySlot) {
    await this.ensureInitialized();

    const apiKey = this.getKey(slot);
    if (!apiKey) {
      return { ok: false, slot, message: `Key slot "${slot}" is not configured in .env.` };
    }

    const row = this.getOrCreateMemoryState(slot);
    const model = this.getModelsToTry()[0];
    const modelEntry = this.getModelEntry(row, model);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);

    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1,
          temperature: 0,
          messages: [{ role: 'user', content: 'ping' }],
        }),
        signal: controller.signal,
      });

      const now = new Date();
      row.lastUsedAt = now;
      row.lastModel = model;
      row.lastStatusCode = res.status;
      modelEntry.lastUsedAt = now.toISOString();
      this.recordHeaders(row, modelEntry, res.headers);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        row.lastError = `${res.status} (${model}): ${errText.slice(0, 260)}`;
        modelEntry.lastError = `${res.status}: ${errText.slice(0, 260)}`;
        if (res.status === 429) {
          const bodyReset = this.extractResetFromBody(errText);
          if (bodyReset.raw) {
            row.resetTokensRaw = bodyReset.raw;
            modelEntry.resetTokensRaw = bodyReset.raw;
          }
          if (bodyReset.resetAt) {
            row.resetAt = bodyReset.resetAt;
            modelEntry.resetAt = bodyReset.resetAt.toISOString();
          }
        }
        await this.persistState(row);
        return {
          ok: false,
          slot,
          statusCode: res.status,
          model,
          message: errText.slice(0, 220),
          status: await this.getStatus(),
        };
      }

      const data: any = await res.json();
      const promptTokens = Number(data?.usage?.prompt_tokens) || 0;
      const completionTokens = Number(data?.usage?.completion_tokens) || 0;
      const totalTokens =
        Number(data?.usage?.total_tokens) || promptTokens + completionTokens;

      row.requestsCount = (row.requestsCount || 0) + 1;
      row.promptTokens = (row.promptTokens || 0) + promptTokens;
      row.completionTokens = (row.completionTokens || 0) + completionTokens;
      row.totalTokens = (row.totalTokens || 0) + totalTokens;
      row.lastError = null;
      modelEntry.requests = (modelEntry.requests || 0) + 1;
      modelEntry.promptTokens = (modelEntry.promptTokens || 0) + promptTokens;
      modelEntry.completionTokens =
        (modelEntry.completionTokens || 0) + completionTokens;
      modelEntry.totalTokens = (modelEntry.totalTokens || 0) + totalTokens;
      modelEntry.lastError = null;

      await this.persistState(row);

      return {
        ok: true,
        slot,
        statusCode: res.status,
        model,
        message: 'API key is healthy and responding.',
        status: await this.getStatus(),
      };
    } catch (err: any) {
      row.lastError = `${model}: ${err?.message || err}`;
      await this.persistState(row);
      return {
        ok: false,
        slot,
        message: String(err?.message || err),
        status: await this.getStatus(),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async resetUsage(slot?: GroqKeySlot) {
    await this.ensureInitialized();

    const targets: GroqKeySlot[] =
      slot === 'primary' || slot === 'backup' ? [slot] : ['primary', 'backup'];

    for (const s of targets) {
      const row = this.getOrCreateMemoryState(s);
      row.requestsCount = 0;
      row.promptTokens = 0;
      row.completionTokens = 0;
      row.totalTokens = 0;
      row.rateLimitHits = 0;
      row.autoFailoverCount = 0;
      row.lastError = null;
      row.modelUsage = {};
      await this.persistState(row);
    }

    return this.getStatus();
  }
}
