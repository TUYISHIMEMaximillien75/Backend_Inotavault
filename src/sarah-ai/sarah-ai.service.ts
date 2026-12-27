import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { SarahKnowledge } from './entities/sarah-knowledge.entity';
import { SarahChatLog } from './entities/sarah-chat-log.entity';
import { Song } from '../songs/entities/song.entity';
import { User } from '../users/entities/user.entity';
import {
  AskSarahDto,
  CreateKnowledgeDto,
  ResolveLogDto,
  UpdateKnowledgeDto,
} from './dto/sarah.dto';
import { DEFAULT_SARAH_KNOWLEDGE } from './sarah-ai.seed';
import {
  SarahLink,
  SarahToolCall,
  SarahToolsService,
} from './sarah-tools.service';
import { GroqService } from '../groq/groq.service';

const GROQ_TIMEOUT_MS = 12000;
const LOW_CONFIDENCE_THRESHOLD = 0.65;

export interface SarahAskResponse {
  logId: string;
  answer: string;
  confidence: number;
  isLowConfidence: boolean;
  lowConfidenceReason: string | null;
  usedKnowledgeTitles: string[];
  suggestedFollowUps: string[];
  links: SarahLink[];
  usedTools: string[];
  poweredBy: 'groq' | 'fallback';
}

interface OptionalUser {
  id: string;
  name?: string;
  email?: string;
  role?: string;
}

@Injectable()
export class SarahAiService implements OnModuleInit {
  private readonly logger = new Logger(SarahAiService.name);

  constructor(
    @InjectRepository(SarahKnowledge)
    private readonly knowledgeRepo: Repository<SarahKnowledge>,
    @InjectRepository(SarahChatLog)
    private readonly chatLogRepo: Repository<SarahChatLog>,
    @InjectRepository(Song)
    private readonly songRepo: Repository<Song>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly sarahTools: SarahToolsService,
    private readonly groqService: GroqService,
  ) {}

  async onModuleInit() {
    try {
      await this.seedDefaultKnowledgeIfEmpty();
    } catch (err: any) {
      this.logger.warn(
        `Could not seed Sarah AI default knowledge: ${err?.message || err}`,
      );
    }
  }

  async seedDefaultKnowledgeIfEmpty(): Promise<number> {
    const count = await this.knowledgeRepo.count();
    if (count > 0) return 0;

    const entries = DEFAULT_SARAH_KNOWLEDGE.map((item) =>
      this.knowledgeRepo.create({
        title: item.title,
        category: item.category,
        content: item.content,
        isActive: true,
        isSystem: true,
        createdBy: 'System',
      }),
    );
    await this.knowledgeRepo.save(entries);
    this.logger.log(
      `Seeded ${entries.length} default Sarah AI knowledge entries.`,
    );
    return entries.length;
  }

  async ask(
    dto: AskSarahDto,
    optionalUser: OptionalUser | null,
  ): Promise<SarahAskResponse> {
    const question = dto.question.trim();

    const [activeKnowledge, totalSongs, totalUsers, categoryRows] =
      await Promise.all([
        this.knowledgeRepo.find({
          where: { isActive: true },
          order: { isSystem: 'DESC', updatedAt: 'DESC' },
        }),
        this.songRepo.count().catch(() => 0),
        this.userRepo.count().catch(() => 0),
        this.songRepo
          .createQueryBuilder('song')
          .select('UPPER(TRIM(song.category))', 'category')
          .addSelect('COUNT(*)::int', 'count')
          .groupBy('UPPER(TRIM(song.category))')
          .orderBy('COUNT(*)', 'DESC')
          .getRawMany()
          .catch(() => [] as { category: string; count: number }[]),
      ]);

    const liveCategories = categoryRows
      .filter((r) => r.category && r.category !== 'UPLOADED')
      .map((r) => `${r.category} (${r.count})`);

    // Step 1: Decide & execute safe read-only DB search tools when needed
    const plannedTools = await this.planDbTools(
      question,
      dto.pagePath || '/',
      dto.pageContext?.openSongId,
      Boolean(optionalUser),
      categoryRows.map((r) => r.category).filter(Boolean),
    );

    const toolExecution =
      plannedTools.length > 0
        ? await this.sarahTools.executeTools(
            plannedTools,
            optionalUser?.id || null,
          )
        : { summaries: [], links: [] };

    const usedTools = toolExecution.summaries.map((s) => s.tool);

    const userContext = optionalUser
      ? `Logged in as ${optionalUser.role || 'USER'}`
      : 'Guest (not logged in)';

    const knowledgeBlock = activeKnowledge
      .map(
        (k, idx) =>
          `[${idx + 1}] Title: ${k.title} | Category: ${k.category}\n${k.content}`,
      )
      .join('\n\n');

    const systemPrompt =
      'You are Sarah AI, the warm, knowledgeable, and helpful assistant built into InotaVault — a digital archive for sacred, liturgical, and choral music sheets (PDF), audio, videos, YouTube matches, and shareable repertoires. ' +
      'Answer clearly, accurately, and concisely in a friendly conversational tone. Match the language the user writes in (English, Kinyarwanda, French, or Swahili). ' +
      'Use ONLY the knowledge base, live platform stats, databaseResults (live read-only DB queries already executed for you), and pageContext (shared by the user voluntarily) to answer. Never invent songs, composers, links, features, buttons, routes, prices, or policies. ' +
      'If databaseResults returned real songs or repertoires, list them clearly by name/artist/category (clickable cards are shown automatically under your message, so you do not need to dump raw UUIDs). If databaseResults returned 0 matches for a search, say honestly that no matching item was found in the archive right now. ' +
      'If pageContext includes visibleErrors, lastApiError, or formHints, diagnose the user’s exact issue first and give concrete steps to fix it (e.g., if status 401 -> log in again; 413 -> file too large; missing required fields -> name those exact fields; Cloudinary/server 500 -> explain it is a server/storage issue and suggest retrying or contacting admin). ' +
      'When giving step-by-step help, use short numbered steps or bullets. Mention exact route paths when helpful (e.g. /songs, /dashboard/upload, /dashboard/repertoires, /dashboard/admin). ' +
      'HONESTY & CONFIDENCE SCORING (very important for admin review): ' +
      'Set "confidence" from 0.0 to 1.0 honestly: ' +
      '- 0.85 to 1.0: directly and completely answered by the knowledge base, databaseResults, pageContext, or live stats. ' +
      '- 0.65 to 0.84: mostly answered with minor inference. ' +
      '- 0.0 to 0.64: uncertain, missing specific policy/detail, asking about something undocumented, future roadmap, billing, private user data, or outside InotaVault. ' +
      'Whenever confidence < 0.65, set "isLowConfidence": true and explain briefly what information is missing in "lowConfidenceReason". ' +
      'Respond ONLY with strict JSON matching: ' +
      '{"answer":"...","confidence":0.0-1.0,"isLowConfidence":boolean,"lowConfidenceReason":"short sentence or empty string","usedKnowledgeTitles":["exact titles used"],"suggestedFollowUps":["up to 3 short follow-up questions"]}';

    const recentHistory = (dto.history || [])
      .slice(-6)
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content.slice(0, 800),
      }));

    const userMessage = JSON.stringify({
      userContext,
      currentPage: dto.pagePath || '/',
      ...(dto.pageContext ? { pageContext: dto.pageContext } : {}),
      livePlatformStats: {
        totalSongs,
        totalUsers,
        activeCategories: liveCategories,
      },
      ...(toolExecution.summaries.length > 0
        ? { databaseResults: toolExecution.summaries }
        : {}),
      knowledgeBase: knowledgeBlock,
      question,
    });

    const groqResult = await this.callGroq(
      systemPrompt,
      recentHistory,
      userMessage,
    );

    let answer: string;
    let confidence: number;
    let isLowConfidence: boolean;
    let lowConfidenceReason: string | null;
    let usedKnowledgeTitles: string[];
    let suggestedFollowUps: string[];
    let poweredBy: 'groq' | 'fallback';

    if (groqResult) {
      poweredBy = 'groq';
      answer = groqResult.answer;
      confidence = Math.max(0, Math.min(1, groqResult.confidence));
      isLowConfidence =
        confidence < LOW_CONFIDENCE_THRESHOLD || groqResult.isLowConfidence;
      lowConfidenceReason =
        groqResult.lowConfidenceReason ||
        (isLowConfidence
          ? 'The knowledge base may be missing details for this question.'
          : null);
      usedKnowledgeTitles = groqResult.usedKnowledgeTitles.slice(0, 6);
      suggestedFollowUps = groqResult.suggestedFollowUps.slice(0, 3);
    } else {
      poweredBy = 'fallback';
      const fallback = this.answerFallback(
        question,
        activeKnowledge,
        totalSongs,
        liveCategories,
        dto.pageContext,
      );
      answer = fallback.answer;
      confidence = fallback.confidence;
      isLowConfidence = true;
      lowConfidenceReason = fallback.reason;
      usedKnowledgeTitles = fallback.titles;
      suggestedFollowUps = [
        'How do I upload a song with AI autofill?',
        'How do I build a Holy Mass repertoire?',
        'What can admins do in InotaVault?',
      ];
    }

    const logEntry = this.chatLogRepo.create({
      sessionId: dto.sessionId || null,
      userId: optionalUser?.id || null,
      userName: optionalUser?.name || null,
      userEmail: optionalUser?.email || null,
      userRole: optionalUser?.role || 'GUEST',
      pagePath: dto.pagePath || null,
      question,
      answer,
      confidence: Number(confidence.toFixed(2)),
      isLowConfidence,
      lowConfidenceReason,
      usedKnowledgeTitles,
      poweredBy,
      resolved: false,
      resolvedNote: null,
    });
    const saved = await this.chatLogRepo.save(logEntry);

    return {
      logId: saved.id,
      answer,
      confidence: saved.confidence,
      isLowConfidence: saved.isLowConfidence,
      lowConfidenceReason: saved.lowConfidenceReason,
      usedKnowledgeTitles: saved.usedKnowledgeTitles,
      suggestedFollowUps,
      links: toolExecution.links,
      usedTools,
      poweredBy,
    };
  }

  private async planDbTools(
    question: string,
    pagePath: string,
    openSongId: string | undefined,
    isAuthenticated: boolean,
    knownCategories: string[],
  ): Promise<SarahToolCall[]> {
    const q = question.toLowerCase();
    const calls: SarahToolCall[] = [];

    // Fast path: if user shared an open song page and asks about "this song"
    const askingAboutCurrentSong =
      Boolean(openSongId) &&
      /\b(this song|this sheet|this music|this piece|here|who composed|who wrote|category of this)\b/i.test(
        q,
      );
    if (askingAboutCurrentSong && openSongId) {
      calls.push({ tool: 'get_song_details', songId: openSongId });
    }

    // Detect if the question might benefit from live DB search
    const looksLikeDbQuery =
      /\b(find|search|show|list|recommend|suggest|have|exist|composed|composer|artist|songs?|music|sheet|pdf|popular|trending|latest|newest|recent|top|repertoire|my uploads?|my songs?|i uploaded|categories|category)\b/i.test(
        q,
      ) ||
      knownCategories.some(
        (cat) => cat && cat.length >= 4 && q.includes(cat.toLowerCase()),
      );

    if (!looksLikeDbQuery) {
      return calls;
    }

    // Try lightweight Groq tool router for accurate query/category/sort extraction
    const routerPrompt =
      'You select read-only database search tools for InotaVault’s assistant Sarah AI. ' +
      'Choose 0 to 2 tools strictly if the user is asking for real songs, artists, categories, their own uploads, or their own repertoires. ' +
      'Do NOT call tools for pure "how to" tutorial questions (like "how do I build a Holy Mass repertoire?"). ' +
      'Available tools: ' +
      '- search_songs: {tool:"search_songs", query?:string, category?:string (exact from knownCategories if mentioned), sort?:"popular"|"latest"|"relevance", limit?:number(1-6)} ' +
      '- list_categories: {tool:"list_categories"} ' +
      '- get_my_songs: {tool:"get_my_songs", query?:string, limit?:number(1-6)} (only if user asks about THEIR own uploaded songs) ' +
      '- get_my_repertoires: {tool:"get_my_repertoires", query?:string, limit?:number(1-6)} (only if user asks about THEIR own saved repertoires) ' +
      'Respond ONLY with strict JSON: {"tools":[...]}';

    const planned = await this.callRouterGroq(
      routerPrompt,
      JSON.stringify({
        question,
        pagePath,
        isAuthenticated,
        knownCategories: knownCategories.filter((c) => c !== 'UPLOADED'),
      }),
    );

    if (planned && Array.isArray(planned)) {
      const allowed = new Set([
        'search_songs',
        'get_song_details',
        'list_categories',
        'get_my_songs',
        'get_my_repertoires',
      ]);
      for (const item of planned) {
        if (item && typeof item.tool === 'string' && allowed.has(item.tool)) {
          calls.push(item as SarahToolCall);
        }
      }
      return calls.slice(0, 3);
    }

    // Deterministic fallback planner if Groq router is unavailable
    if (/\b(my repertoires?|my song lists?|saved repertoires?)\b/i.test(q)) {
      calls.push({ tool: 'get_my_repertoires', limit: 5 });
    } else if (/\b(my songs?|my uploads?|i uploaded)\b/i.test(q)) {
      calls.push({ tool: 'get_my_songs', limit: 5 });
    } else {
      const matchedCat = knownCategories.find(
        (c) => c && c !== 'UPLOADED' && c.length >= 4 && q.includes(c.toLowerCase()),
      );
      if (matchedCat) {
        calls.push({
          tool: 'search_songs',
          category: matchedCat,
          sort: /\b(latest|new|recent)\b/i.test(q) ? 'latest' : 'popular',
          limit: 5,
        });
      }
    }

    return calls.slice(0, 3);
  }

  private async callRouterGroq(
    systemPrompt: string,
    userMessage: string,
  ): Promise<any[] | null> {
    const res = await this.groqService.chatJson<{ tools?: any[] }>({
      label: 'Sarah Router',
      temperature: 0,
      maxTokens: 220,
      timeoutMs: 6000,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    });
    if (res && Array.isArray(res.data?.tools)) {
      return res.data.tools;
    }
    return null;
  }

  private async callGroq(
    systemPrompt: string,
    history: { role: string; content: string }[],
    userMessage: string,
  ): Promise<{
    answer: string;
    confidence: number;
    isLowConfidence: boolean;
    lowConfidenceReason: string;
    usedKnowledgeTitles: string[];
    suggestedFollowUps: string[];
  } | null> {
    const res = await this.groqService.chatJson<any>({
      label: 'Sarah AI',
      temperature: 0.25,
      maxTokens: 700,
      timeoutMs: GROQ_TIMEOUT_MS,
      messages: [
        { role: 'system', content: systemPrompt },
        ...history,
        { role: 'user', content: userMessage },
      ],
    });

    const parsed = res?.data;
    if (!parsed || typeof parsed.answer !== 'string' || !parsed.answer.trim()) {
      return null;
    }

    return {
      answer: parsed.answer.trim(),
      confidence:
        typeof parsed.confidence === 'number' ? parsed.confidence : 0.6,
      isLowConfidence: Boolean(parsed.isLowConfidence),
      lowConfidenceReason:
        typeof parsed.lowConfidenceReason === 'string'
          ? parsed.lowConfidenceReason.trim()
          : '',
      usedKnowledgeTitles: Array.isArray(parsed.usedKnowledgeTitles)
        ? parsed.usedKnowledgeTitles.filter((t: any) => typeof t === 'string')
        : [],
      suggestedFollowUps: Array.isArray(parsed.suggestedFollowUps)
        ? parsed.suggestedFollowUps.filter((t: any) => typeof t === 'string')
        : [],
    };
  }

  private answerFallback(
    question: string,
    knowledge: SarahKnowledge[],
    totalSongs: number,
    liveCategories: string[],
    pageContext?: AskSarahDto['pageContext'],
  ): {
    answer: string;
    confidence: number;
    reason: string;
    titles: string[];
  } {
    // If user voluntarily shared page error details, diagnose them even offline
    if (
      pageContext &&
      (pageContext.lastApiError ||
        (pageContext.visibleErrors && pageContext.visibleErrors.length > 0) ||
        (pageContext.formHints && pageContext.formHints.length > 0))
    ) {
      const lines: string[] = [
        'Here is what I spotted on your current page:',
      ];
      if (pageContext.lastApiError) {
        const err = pageContext.lastApiError;
        lines.push(
          `- **Last request failed**: \`${err.method || 'REQUEST'} ${err.path || ''}\` (HTTP ${err.status ?? 'error'}): ${err.message || 'Unknown error'}`,
        );
      }
      if (pageContext.visibleErrors?.length) {
        for (const msg of pageContext.visibleErrors) {
          lines.push(`- **Visible error**: ${msg}`);
        }
      }
      if (pageContext.formHints?.length) {
        for (const hint of pageContext.formHints) {
          lines.push(`- **Form check**: ${hint}`);
        }
      }
      const status = pageContext.lastApiError?.status;
      if (status === 413) {
        lines.push(
          '\nFix: One or more uploaded files are too large (PDF limit is 15 MB). Compress or choose a smaller file and retry.',
        );
      } else if (status === 401) {
        lines.push(
          '\nFix: Your session expired. Please sign in again at /login.',
        );
      }
      return {
        answer: lines.join('\n'),
        confidence: 0.7,
        reason: 'Diagnosed directly from user-shared page context (offline fallback).',
        titles: ['Troubleshooting Common Issues'],
      };
    }

    const qTokens = question
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3);

    const scored = knowledge
      .map((k) => {
        const hay = `${k.title} ${k.category} ${k.content}`.toLowerCase();
        const hits = qTokens.reduce(
          (sum, tok) => sum + (hay.includes(tok) ? 1 : 0),
          0,
        );
        return { k, hits };
      })
      .sort((a, b) => b.hits - a.hits);

    const top = scored[0];
    if (top && top.hits >= 2) {
      return {
        answer:
          `I'm having trouble reaching my AI model right now, so here is the most relevant info from InotaVault's guide (${top.k.title}):\n\n` +
          `${top.k.content}\n\n` +
          `Currently InotaVault has ${totalSongs} songs across ${liveCategories.length} categories.`,
        confidence: 0.52,
        reason: 'Answered using offline keyword fallback (Groq unavailable or rate-limited).',
        titles: [top.k.title],
      };
    }

    return {
      answer:
        "I'm not fully sure about that yet, and I want to give you an accurate answer. I've flagged your question for the InotaVault admin team to review and teach me! " +
        "In the meantime, feel free to ask me about uploading songs, AI autofill, YouTube matching, categories, building Holy Mass repertoires, or navigating your dashboard.",
      confidence: 0.3,
      reason: 'Could not find a strong match in the knowledge base (AI fallback triggered).',
      titles: [],
    };
  }

  // ═══════════════════ ADMIN: STATS ═══════════════════

  async getAdminStats() {
    const [
      totalQuestions,
      lowConfidenceCount,
      unresolvedLowConfidence,
      totalKnowledge,
      activeKnowledge,
    ] = await Promise.all([
      this.chatLogRepo.count(),
      this.chatLogRepo.count({ where: { isLowConfidence: true } }),
      this.chatLogRepo.count({
        where: { isLowConfidence: true, resolved: false },
      }),
      this.knowledgeRepo.count(),
      this.knowledgeRepo.count({ where: { isActive: true } }),
    ]);

    const avgRow = await this.chatLogRepo
      .createQueryBuilder('log')
      .select('AVG(log.confidence)', 'avg')
      .getRawOne();

    const avgConfidence = avgRow?.avg
      ? Number(Number(avgRow.avg).toFixed(2))
      : 0;

    return {
      totalQuestions,
      lowConfidenceCount,
      unresolvedLowConfidence,
      totalKnowledge,
      activeKnowledge,
      avgConfidence,
    };
  }

  // ═══════════════════ ADMIN: KNOWLEDGE BASE ═══════════════════

  async listKnowledge() {
    return this.knowledgeRepo.find({
      order: { isActive: 'DESC', updatedAt: 'DESC' },
    });
  }

  async createKnowledge(dto: CreateKnowledgeDto, admin: User) {
    const entry = this.knowledgeRepo.create({
      title: dto.title.trim(),
      category: (dto.category || 'General').trim(),
      content: dto.content.trim(),
      isActive: dto.isActive ?? true,
      isSystem: false,
      createdBy: admin.name || admin.email || 'Admin',
    });
    const saved = await this.knowledgeRepo.save(entry);

    if (dto.sourceLogId) {
      await this.chatLogRepo
        .update(dto.sourceLogId, {
          resolved: true,
          resolvedNote: `Taught Sarah via knowledge: "${saved.title}"`,
        })
        .catch(() => {});
    }

    return saved;
  }

  async updateKnowledge(id: string, dto: UpdateKnowledgeDto) {
    const entry = await this.knowledgeRepo.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Knowledge entry not found');

    if (dto.title !== undefined) entry.title = dto.title.trim();
    if (dto.category !== undefined) entry.category = dto.category.trim();
    if (dto.content !== undefined) entry.content = dto.content.trim();
    if (dto.isActive !== undefined) entry.isActive = dto.isActive;

    return this.knowledgeRepo.save(entry);
  }

  async deleteKnowledge(id: string) {
    const entry = await this.knowledgeRepo.findOne({ where: { id } });
    if (!entry) throw new NotFoundException('Knowledge entry not found');
    await this.knowledgeRepo.remove(entry);
    return { message: 'Knowledge entry deleted successfully' };
  }

  // ═══════════════════ ADMIN: CHAT LOGS ═══════════════════

  async listLogs(
    filter: 'all' | 'low-confidence' | 'unresolved' = 'all',
    search?: string,
    limit = 100,
  ) {
    const max = Math.max(1, Math.min(250, limit || 100));
    const qb = this.chatLogRepo
      .createQueryBuilder('log')
      .orderBy('log.createdAt', 'DESC')
      .take(max);

    if (filter === 'low-confidence') {
      qb.andWhere('log.isLowConfidence = :low', { low: true });
    } else if (filter === 'unresolved') {
      qb.andWhere('log.isLowConfidence = :low', { low: true });
      qb.andWhere('log.resolved = :resolved', { resolved: false });
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      qb.andWhere(
        '(log.question ILIKE :q OR log.answer ILIKE :q OR COALESCE(log.userName, \'\') ILIKE :q OR COALESCE(log.userEmail, \'\') ILIKE :q)',
        { q },
      );
    }

    return qb.getMany();
  }

  async resolveLog(id: string, dto: ResolveLogDto) {
    const log = await this.chatLogRepo.findOne({ where: { id } });
    if (!log) throw new NotFoundException('Chat log not found');

    log.resolved = dto.resolved;
    if (dto.resolvedNote !== undefined) {
      log.resolvedNote = dto.resolvedNote.trim() || null;
    }
    return this.chatLogRepo.save(log);
  }

  async deleteLog(id: string) {
    const log = await this.chatLogRepo.findOne({ where: { id } });
    if (!log) throw new NotFoundException('Chat log not found');
    await this.chatLogRepo.remove(log);
    return { message: 'Chat log deleted successfully' };
  }
}
