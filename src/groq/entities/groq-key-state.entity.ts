import {
  Column,
  Entity,
  PrimaryColumn,
  UpdateDateColumn,
} from 'typeorm';

export type GroqKeySlot = 'primary' | 'backup';

export interface ModelUsageEntry {
  requests: number;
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
  lastError: string | null;
  lastUsedAt: string | null;
}

@Entity('groq_key_state')
export class GroqKeyState {
  /** 'primary' | 'backup' | '__config__' (stores activeSlot on row id='__config__') */
  @PrimaryColumn({ type: 'varchar', length: 32 })
  slot: string;

  @Column({ type: 'varchar', length: 16, default: 'primary' })
  activeSlot: GroqKeySlot;

  @Column({ type: 'int', default: 0 })
  requestsCount: number;

  @Column({ type: 'int', default: 0 })
  promptTokens: number;

  @Column({ type: 'int', default: 0 })
  completionTokens: number;

  @Column({ type: 'int', default: 0 })
  totalTokens: number;

  @Column({ type: 'int', default: 0 })
  rateLimitHits: number;

  @Column({ type: 'int', default: 0 })
  autoFailoverCount: number;

  @Column({ type: 'int', nullable: true })
  remainingTokens: number | null;

  @Column({ type: 'int', nullable: true })
  limitTokens: number | null;

  @Column({ type: 'int', nullable: true })
  remainingRequests: number | null;

  @Column({ type: 'int', nullable: true })
  limitRequests: number | null;

  @Column({ type: 'varchar', nullable: true })
  resetTokensRaw: string | null;

  @Column({ type: 'timestamp', nullable: true })
  resetAt: Date | null;

  @Column({ type: 'int', nullable: true })
  lastStatusCode: number | null;

  @Column({ type: 'varchar', nullable: true })
  lastModel: string | null;

  @Column({ type: 'text', nullable: true })
  lastError: string | null;

  @Column({ type: 'timestamp', nullable: true })
  lastUsedAt: Date | null;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  modelUsage: Record<string, ModelUsageEntry>;

  @UpdateDateColumn()
  updatedAt: Date;
}
