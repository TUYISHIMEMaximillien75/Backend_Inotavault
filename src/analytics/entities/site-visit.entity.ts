import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity('site_visit')
@Index('IDX_site_visit_visited_at', ['visitedAt'])
@Index('IDX_site_visit_visitor_key', ['visitorKey'])
@Index('IDX_site_visit_path', ['path'])
@Index('IDX_site_visit_country', ['country'])
export class SiteVisit {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 64 })
  visitorKey: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  sessionId: string | null;

  @Column({ type: 'varchar', length: 512 })
  path: string;

  @Column({ type: 'varchar', length: 512, nullable: true })
  referrer: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  ipMasked: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  country: string | null;

  @Column({ type: 'varchar', length: 8, nullable: true })
  countryCode: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  region: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  city: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  timezone: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  device: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  browser: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  os: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  userId: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  visitedAt: Date;
}
