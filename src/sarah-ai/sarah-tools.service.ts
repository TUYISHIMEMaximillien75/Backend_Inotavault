import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, ILike } from 'typeorm';
import { Song } from '../songs/entities/song.entity';
import { Repertoire } from '../repertoire/entities/repertoire.entity';
import { isUuid } from '../songs/song-slug.util';

export interface SarahLink {
  type: 'song' | 'repertoire' | 'page';
  label: string;
  url: string;
  meta: string;
}

export interface SarahToolCall {
  tool:
    | 'search_songs'
    | 'get_song_details'
    | 'get_my_songs'
    | 'get_my_repertoires'
    | 'list_categories';
  query?: string;
  category?: string;
  sort?: 'popular' | 'latest' | 'relevance';
  songId?: string;
  limit?: number;
}

export interface SarahToolExecutionResult {
  summaries: { tool: string; params: Record<string, any>; count: number; data: any }[];
  links: SarahLink[];
}

@Injectable()
export class SarahToolsService {
  constructor(
    @InjectRepository(Song)
    private readonly songRepo: Repository<Song>,
    @InjectRepository(Repertoire)
    private readonly repertoireRepo: Repository<Repertoire>,
  ) {}

  async executeTools(
    calls: SarahToolCall[],
    userId: string | null,
  ): Promise<SarahToolExecutionResult> {
    const summaries: SarahToolExecutionResult['summaries'] = [];
    const links: SarahLink[] = [];
    const seenUrls = new Set<string>();

    const pushLink = (link: SarahLink) => {
      if (seenUrls.has(link.url) || links.length >= 6) return;
      seenUrls.add(link.url);
      links.push(link);
    };

    for (const call of calls.slice(0, 3)) {
      const limit = Math.max(1, Math.min(8, Number(call.limit) || 5));

      if (call.tool === 'search_songs') {
        const result = await this.searchSongs(
          call.query,
          call.category,
          call.sort,
          limit,
        );
        summaries.push({
          tool: 'search_songs',
          params: {
            query: call.query || '',
            category: call.category || '',
            sort: call.sort || 'relevance',
          },
          count: result.length,
          data: result,
        });
        for (const s of result) {
          pushLink({
            type: 'song',
            label: s.name,
            url: s.url,
            meta: [s.artist || 'Unknown artist', s.category].filter(Boolean).join(' · '),
          });
        }
      } else if (call.tool === 'get_song_details') {
        const key = (call.songId || '').trim();
        if (!key) continue;
        const song = await this.getSongDetails(key);
        summaries.push({
          tool: 'get_song_details',
          params: { songId: key },
          count: song ? 1 : 0,
          data: song,
        });
        if (song) {
          pushLink({
            type: 'song',
            label: song.name,
            url: song.url,
            meta: [song.artist || 'Unknown artist', song.category].filter(Boolean).join(' · '),
          });
        }
      } else if (call.tool === 'list_categories') {
        const cats = await this.listCategories();
        summaries.push({
          tool: 'list_categories',
          params: {},
          count: cats.length,
          data: cats,
        });
      } else if (call.tool === 'get_my_songs') {
        if (!userId) {
          summaries.push({
            tool: 'get_my_songs',
            params: {},
            count: 0,
            data: { error: 'User is not logged in. Ask them to sign in at /login to see their uploaded songs.' },
          });
          continue;
        }
        const mine = await this.getMySongs(userId, call.query, limit);
        summaries.push({
          tool: 'get_my_songs',
          params: { query: call.query || '' },
          count: mine.length,
          data: mine,
        });
        for (const s of mine) {
          pushLink({
            type: 'song',
            label: s.name,
            url: s.url,
            meta: [s.artist || 'Unknown artist', s.category, 'Your upload'].filter(Boolean).join(' · '),
          });
        }
      } else if (call.tool === 'get_my_repertoires') {
        if (!userId) {
          summaries.push({
            tool: 'get_my_repertoires',
            params: {},
            count: 0,
            data: { error: 'User is not logged in. Ask them to sign in at /login to view their repertoires.' },
          });
          continue;
        }
        const reps = await this.getMyRepertoires(userId, call.query, limit);
        summaries.push({
          tool: 'get_my_repertoires',
          params: { query: call.query || '' },
          count: reps.length,
          data: reps,
        });
        for (const r of reps) {
          pushLink({
            type: 'repertoire',
            label: r.title,
            url: r.publicUrl,
            meta: `${r.event_type} · ${r.sectionCount} sections`,
          });
        }
      }
    }

    return { summaries, links };
  }

  private async searchSongs(
    rawQuery?: string,
    rawCategory?: string,
    sort: 'popular' | 'latest' | 'relevance' = 'relevance',
    limit = 5,
  ) {
    const qb = this.songRepo.createQueryBuilder('s');

    const category = (rawCategory || '').trim().toUpperCase();
    if (category && category !== 'ALL') {
      qb.andWhere('UPPER(TRIM(s.category)) = :category', { category });
    }

    const query = (rawQuery || '').trim();
    if (query) {
      const pattern = `%${query}%`;
      qb.andWhere(
        '(s.name ILIKE :pattern OR COALESCE(s.artist, \'\') ILIKE :pattern OR COALESCE(s.album, \'\') ILIKE :pattern OR COALESCE(s.description, \'\') ILIKE :pattern OR s.category ILIKE :pattern)',
        { pattern },
      );
    }

    if (sort === 'popular') {
      qb.orderBy('s.view_count + (s.likes * 3)', 'DESC');
    } else if (sort === 'latest') {
      qb.orderBy('s.createdAt', 'DESC');
    } else if (query) {
      // Favor title/artist match first, then popularity
      qb.orderBy(
        `CASE WHEN s.name ILIKE :exactPrefix THEN 0 WHEN s.name ILIKE :pattern THEN 1 ELSE 2 END`,
        'ASC',
      )
        .setParameter('exactPrefix', `${query}%`)
        .addOrderBy('s.view_count', 'DESC');
    } else {
      qb.orderBy('s.createdAt', 'DESC');
    }

    const songs = await qb.take(limit).getMany();
    return songs.map((s) => this.formatSong(s));
  }

  private async getSongDetails(idOrSlug: string) {
    const song = isUuid(idOrSlug)
      ? await this.songRepo.findOne({ where: { id: idOrSlug } })
      : await this.songRepo.findOne({ where: { slug: ILike(idOrSlug) } });
    return song ? this.formatSong(song, true) : null;
  }

  private async listCategories() {
    const rows = await this.songRepo
      .createQueryBuilder('s')
      .select('UPPER(TRIM(s.category))', 'category')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('UPPER(TRIM(s.category))')
      .orderBy('COUNT(*)', 'DESC')
      .getRawMany();

    return rows.filter((r) => r.category && r.category !== 'UPLOADED');
  }

  private async getMySongs(userId: string, rawQuery?: string, limit = 5) {
    const qb = this.songRepo
      .createQueryBuilder('s')
      .where('s.uploader_id = :userId', { userId });

    const query = (rawQuery || '').trim();
    if (query) {
      const pattern = `%${query}%`;
      qb.andWhere(
        '(s.name ILIKE :pattern OR COALESCE(s.artist, \'\') ILIKE :pattern OR s.category ILIKE :pattern)',
        { pattern },
      );
    }

    const songs = await qb.orderBy('s.createdAt', 'DESC').take(limit).getMany();
    return songs.map((s) => this.formatSong(s));
  }

  private async getMyRepertoires(userId: string, rawQuery?: string, limit = 5) {
    const qb = this.repertoireRepo
      .createQueryBuilder('r')
      .leftJoinAndSelect('r.sections', 'sec')
      .leftJoinAndSelect('sec.songs', 'rs')
      .where('r.user_id = :userId', { userId });

    const query = (rawQuery || '').trim();
    if (query) {
      const pattern = `%${query}%`;
      qb.andWhere(
        '(r.title ILIKE :pattern OR r.event_type ILIKE :pattern)',
        { pattern },
      );
    }

    const reps = await qb.orderBy('r.createdAt', 'DESC').take(limit).getMany();
    return reps.map((r) => ({
      id: r.id,
      title: r.title,
      event_type: r.event_type,
      sectionCount: r.sections?.length || 0,
      songCount: (r.sections || []).reduce(
        (sum, sec) => sum + (sec.songs?.length || 0),
        0,
      ),
      publicUrl: `/repertoire/${r.id}`,
      editUrl: `/dashboard/edit_repertoire/${r.id}`,
      createdAt: r.createdAt,
    }));
  }

  private formatSong(s: Song, includeFullDesc = false) {
    const desc = (s.description || '').trim();
    return {
      id: s.id,
      slug: s.slug || null,
      name: s.name,
      artist: s.artist || 'Unknown',
      category: s.category,
      album: s.album || 'Unknown',
      description: includeFullDesc
        ? desc.slice(0, 600)
        : desc.slice(0, 140),
      hasPdf: Boolean(s.pdf_sheet),
      hasAudio: Boolean(s.audio_file),
      hasVideo: Boolean(s.video_file || s.external_link),
      views: s.view_count || 0,
      likes: s.likes || 0,
      url: `/songs/${s.slug || s.id}`,
    };
  }
}
