import {
  Column,
  CreateDateColumn,
  Entity,
  PrimaryGeneratedColumn,
} from 'typeorm';

@Entity('sarah_chat_logs')
export class SarahChatLog {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', nullable: true })
  sessionId: string | null;

  @Column({ type: 'varchar', nullable: true })
  userId: string | null;

  @Column({ type: 'varchar', nullable: true })
  userName: string | null;

  @Column({ type: 'varchar', nullable: true })
  userEmail: string | null;

  @Column({ type: 'varchar', default: 'GUEST' })
  userRole: string;

  @Column({ type: 'varchar', nullable: true })
  pagePath: string | null;

  @Column({ type: 'text' })
  question: string;

  @Column({ type: 'text' })
  answer: string;

  @Column({ type: 'float', default: 0.5 })
  confidence: number;

  @Column({ default: false })
  isLowConfidence: boolean;

  @Column({ type: 'text', nullable: true })
  lowConfidenceReason: string | null;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  usedKnowledgeTitles: string[];

  @Column({ type: 'varchar', default: 'groq' })
  poweredBy: string;

  @Column({ default: false })
  resolved: boolean;

  @Column({ type: 'text', nullable: true })
  resolvedNote: string | null;

  @CreateDateColumn()
  createdAt: Date;
}
