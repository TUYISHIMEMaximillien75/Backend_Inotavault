import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Song } from '../songs/entities/song.entity';
import { Like } from '../likes/entities/like.entity';
import { Comment } from '../comments/entities/comment.entity';
import { SongInteraction } from '../song_interactions/entities/song_interaction.entity';
import { Repertoire } from '../repertoire/entities/repertoire.entity';
import { RepertoireSong } from '../repertoire/entities/repertoire-song.entity';

export interface RecommendedSongDto {
  id: string;
  name: string;
  artist: string | null;
  category: string;
  album: string | null;
  description: string | null;
  pdf_sheet: string | null;
  audio_file: string | null;
  video_file: string | null;
  external_link: string | null;
  coverImage: string | null;
  likes: number;
  view_count: number;
  downloads_count: number;
  createdAt: Date;
  score: number;
  reason: string;
}

export interface RecommendationsResponse {
  songs: RecommendedSongDto[];
  poweredBy: 'groq' | 'hybrid';
  strategy: 'personalized' | 'trending' | 'similar';
  generatedAt: string;
  cached: boolean;
}

interface TasteProfile {
  hasActivity: boolean;
  categoryWeights: Map<string, number>;
  artistWeights: Map<string, number>;
  uploaderWeights: Map<string, number>;
  eventTypes: string[];
  recentSongSummaries: string[];
  ownedSongIds: Set<string>;
  repertoireSongIds: Set<string>;
  engagedSongIds: Set<string>;
}

interface ScoredCandidate {
  song: Song;
  score: number;
  reason: string;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes (also invalidated immediately on activity)
const HALF_LIFE_DAYS = 30;
const GROQ_TIMEOUT_MS = 8000;

@Injectable()
export class RecommendationsService {
  private readonly logger = new Logger(RecommendationsService.name);
  private readonly cache = new Map<string, { expiresAt: number; data: RecommendationsResponse }>();
  private readonly shownHistory = new Map<string, Set<string>>();

  constructor(
    @InjectRepository(Song)
    private readonly songRepo: Repository<Song>,
    @InjectRepository(Like)
    private readonly likeRepo: Repository<Like>,
    @InjectRepository(Comment)
    private readonly commentRepo: Repository<Comment>,
    @InjectRepository(SongInteraction)
    private readonly interactionRepo: Repository<SongInteraction>,
    @InjectRepository(Repertoire)
    private readonly repertoireRepo: Repository<Repertoire>,
    @InjectRepository(RepertoireSong)
    private readonly repertoireSongRepo: Repository<RepertoireSong>,
  ) {}

  invalidateUserCache(userId: string) {
    for (const key of this.cache.keys()) {
      if (
        key.startsWith(`user:${userId}:`) ||
        key.startsWith(`feed:${userId}:`) ||
        key.startsWith(`for-you:${userId}:`) ||
        key.includes(`:${userId}:`)
      ) {
        this.cache.delete(key);
      }
    }
  }

  invalidateForActivity(userId?: string | null) {
    if (userId) {
      this.invalidateUserCache(userId);
    }
    // Always invalidate public/community trending feed & similar caches so activity reflects immediately
    for (const key of this.cache.keys()) {
      if (
        key.startsWith('feed:anon:') ||
        key.startsWith('for-you:anon:') ||
        key.startsWith('similar:')
      ) {
        this.cache.delete(key);
      }
    }
  }

  invalidateAll() {
    this.cache.clear();
  }

  private timeDecay(date?: Date | string | null): number {
    if (!date) return 0.5;
    const ageDays = Math.max(0, (Date.now() - new Date(date).getTime()) / (1000 * 60 * 60 * 24));
    return Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS);
  }

  private addWeight(map: Map<string, number>, key: string | null | undefined, amount: number) {
    const normalized = (key || '').trim().toUpperCase();
    if (!normalized) return;
    map.set(normalized, (map.get(normalized) || 0) + amount);
  }

  private maxMapVal(map: Map<string, number>): number {
    let max = 0;
    for (const v of map.values()) {
      if (v > max) max = v;
    }
    return max;
  }

  private toDto(song: Song, score: number, reason: string): RecommendedSongDto {
    return {
      id: song.id,
      name: song.name,
      artist: song.artist || null,
      category: song.category,
      album: song.album || null,
      description: song.description || null,
      pdf_sheet: song.pdf_sheet || null,
      audio_file: song.audio_file || null,
      video_file: song.video_file || null,
      external_link: song.external_link || null,
      coverImage: song.coverImage || null,
      likes: song.likes || 0,
      view_count: song.view_count || 0,
      downloads_count: song.downloads_count || 0,
      createdAt: song.createdAt,
      score: Number(score.toFixed(3)),
      reason,
    };
  }

  private buildTasteProfile(
    userId: string,
    songsById: Map<string, Song>,
    allSongs: Song[],
    likes: Like[],
    comments: Comment[],
    interactions: SongInteraction[],
    repertoires: Repertoire[],
  ): TasteProfile {
    const categoryWeights = new Map<string, number>();
    const artistWeights = new Map<string, number>();
    const uploaderWeights = new Map<string, number>();
    const ownedSongIds = new Set<string>();
    const repertoireSongIds = new Set<string>();
    const engagedSongIds = new Set<string>();
    const eventTypesSet = new Set<string>();
    const recentEvents: Array<{ date: number; label: string }> = [];

    const recordSongSignal = (song: Song | undefined, baseWeight: number, date?: Date | string | null, trackRecent = true) => {
      if (!song) return;
      const w = baseWeight * (0.4 + 0.6 * this.timeDecay(date));
      this.addWeight(categoryWeights, song.category, w);
      this.addWeight(artistWeights, song.artist, w);
      this.addWeight(uploaderWeights, song.uploader_id, w * 0.5);
      if (trackRecent) {
        recentEvents.push({
          date: date ? new Date(date).getTime() : 0,
          label: `${song.name} (${song.category}${song.artist ? `, by ${song.artist}` : ''})`,
        });
      }
    };

    for (const song of allSongs) {
      if (song.uploader_id === userId) {
        ownedSongIds.add(song.id);
        recordSongSignal(song, 4, song.createdAt, true);
      }
    }

    for (const rep of repertoires) {
      if (rep.user_id !== userId) continue;
      if (rep.event_type) eventTypesSet.add(rep.event_type);
      for (const section of rep.sections || []) {
        for (const rs of section.songs || []) {
          if (rs.song_id) {
            repertoireSongIds.add(rs.song_id);
            engagedSongIds.add(rs.song_id);
            recordSongSignal(songsById.get(rs.song_id), 5, rep.updatedAt || rep.createdAt, true);
          }
        }
      }
    }

    for (const like of likes) {
      if (like.user_id !== userId) continue;
      engagedSongIds.add(like.song_id);
      recordSongSignal(songsById.get(like.song_id), 3, like.createdAt, true);
    }

    for (const comment of comments) {
      if (comment.user_id !== userId) continue;
      engagedSongIds.add(comment.song_id);
      recordSongSignal(songsById.get(comment.song_id), 3, comment.createdAt, true);
    }

    for (const interaction of interactions) {
      if (interaction.user_id !== userId) continue;
      engagedSongIds.add(interaction.song_id);
      const act = (interaction.action || '').toLowerCase();
      const weight =
        act === 'download' || act === 'share' ? 4 :
        act === 'play' ? 2 : 1;
      recordSongSignal(songsById.get(interaction.song_id), weight, interaction.created_at, act !== 'view');
    }

    const dedupRecent: string[] = [];
    const seenLabels = new Set<string>();
    for (const ev of recentEvents.sort((a, b) => b.date - a.date)) {
      if (!seenLabels.has(ev.label)) {
        seenLabels.add(ev.label);
        dedupRecent.push(ev.label);
      }
      if (dedupRecent.length >= 10) break;
    }

    const hasActivity =
      categoryWeights.size > 0 ||
      artistWeights.size > 0 ||
      engagedSongIds.size > 0 ||
      ownedSongIds.size > 0;

    return {
      hasActivity,
      categoryWeights,
      artistWeights,
      uploaderWeights,
      eventTypes: [...eventTypesSet].slice(0, 6),
      recentSongSummaries: dedupRecent,
      ownedSongIds,
      repertoireSongIds,
      engagedSongIds,
    };
  }

  private buildCoOccurrenceMap(repertoires: Repertoire[]): Map<string, Map<string, number>> {
    const coOcc = new Map<string, Map<string, number>>();
    for (const rep of repertoires) {
      const ids = new Set<string>();
      for (const section of rep.sections || []) {
        for (const rs of section.songs || []) {
          if (rs.song_id) ids.add(rs.song_id);
        }
      }
      const list = [...ids];
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          if (!coOcc.has(a)) coOcc.set(a, new Map());
          if (!coOcc.has(b)) coOcc.set(b, new Map());
          coOcc.get(a)!.set(b, (coOcc.get(a)!.get(b) || 0) + 1);
          coOcc.get(b)!.set(a, (coOcc.get(b)!.get(a) || 0) + 1);
        }
      }
    }
    return coOcc;
  }

  private applyDiversity(candidates: ScoredCandidate[], targetCount: number): ScoredCandidate[] {
    const pool = [...candidates].sort((a, b) => b.score - a.score);
    const chosen: ScoredCandidate[] = [];
    const catCount = new Map<string, number>();
    const artistCount = new Map<string, number>();

    while (chosen.length < targetCount && pool.length > 0) {
      let bestIdx = 0;
      let bestAdj = -Infinity;
      const scanLimit = Math.min(pool.length, 20);
      for (let i = 0; i < scanLimit; i++) {
        const c = pool[i];
        const cat = (c.song.category || '').toUpperCase();
        const art = (c.song.artist || '').toUpperCase();
        const penalty =
          (catCount.get(cat) || 0) * 0.08 +
          (art ? (artistCount.get(art) || 0) * 0.12 : 0);
        const adj = c.score - penalty;
        if (adj > bestAdj) {
          bestAdj = adj;
          bestIdx = i;
        }
      }
      const [picked] = pool.splice(bestIdx, 1);
      chosen.push(picked);
      const cat = (picked.song.category || '').toUpperCase();
      const art = (picked.song.artist || '').toUpperCase();
      catCount.set(cat, (catCount.get(cat) || 0) + 1);
      if (art) artistCount.set(art, (artistCount.get(art) || 0) + 1);
    }

    return chosen;
  }

  async getForUser(userId: string, limit = 8, refresh = false): Promise<RecommendationsResponse> {
    const clampedLimit = Math.max(1, Math.min(20, limit || 8));
    const cacheKey = `user:${userId}:${clampedLimit}`;

    if (!refresh) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return { ...hit.data, cached: true };
      }
    }

    const [allSongs, likes, comments, interactions, repertoires] = await Promise.all([
      this.songRepo.find(),
      this.likeRepo.find(),
      this.commentRepo.find(),
      this.interactionRepo.find(),
      this.repertoireRepo.find({ relations: ['sections', 'sections.songs'] }),
    ]);

    if (allSongs.length === 0) {
      return {
        songs: [],
        poweredBy: 'hybrid',
        strategy: 'trending',
        generatedAt: new Date().toISOString(),
        cached: false,
      };
    }

    const songsById = new Map(allSongs.map((s) => [s.id, s]));
    const profile = this.buildTasteProfile(userId, songsById, allSongs, likes, comments, interactions, repertoires);
    const coOcc = this.buildCoOccurrenceMap(repertoires);

    // Collaborative user overlap based on likes, comments, and repertoire songs
    const userSongSets = new Map<string, Set<string>>();
    const addUserSong = (uid: string | null | undefined, sid: string | null | undefined) => {
      if (!uid || !sid) return;
      if (!userSongSets.has(uid)) userSongSets.set(uid, new Set());
      userSongSets.get(uid)!.add(sid);
    };
    for (const l of likes) addUserSong(l.user_id, l.song_id);
    for (const c of comments) addUserSong(c.user_id, c.song_id);
    for (const r of repertoires) {
      for (const sec of r.sections || []) {
        for (const rs of sec.songs || []) addUserSong(r.user_id, rs.song_id);
      }
    }
    const mySet = new Set<string>([...profile.engagedSongIds, ...profile.ownedSongIds]);
    const collabSongScores = new Map<string, number>();

    for (const [otherUid, otherSet] of userSongSets.entries()) {
      if (otherUid === userId) continue;
      let overlap = 0;
      for (const sid of mySet) {
        if (otherSet.has(sid)) overlap++;
      }
      if (overlap === 0) continue;
      const similarity = overlap / Math.sqrt(Math.max(1, mySet.size * otherSet.size));
      for (const sid of otherSet) {
        if (!profile.ownedSongIds.has(sid)) {
          collabSongScores.set(sid, (collabSongScores.get(sid) || 0) + similarity);
        }
      }
    }

    // Also add repertoire co-occurrence boost
    for (const sid of profile.repertoireSongIds) {
      const neighbors = coOcc.get(sid);
      if (!neighbors) continue;
      for (const [neighborId, count] of neighbors.entries()) {
        if (!profile.repertoireSongIds.has(neighborId)) {
          collabSongScores.set(neighborId, (collabSongScores.get(neighborId) || 0) + count * 0.6);
        }
      }
    }

    // Filter candidates: prefer songs not uploaded by the user (fallback to all if catalog is small)
    let candidates = allSongs.filter((s) => !profile.ownedSongIds.has(s.id));
    if (candidates.length < clampedLimit) {
      candidates = allSongs;
    }

    const maxCat = Math.max(1, this.maxMapVal(profile.categoryWeights));
    const maxArt = Math.max(1, this.maxMapVal(profile.artistWeights));
    const maxUp = Math.max(1, this.maxMapVal(profile.uploaderWeights));
    const maxCollab = Math.max(1, this.maxMapVal(collabSongScores));
    const maxRawPop = Math.max(
      1,
      ...candidates.map((s) => Math.log1p((s.likes || 0) * 3 + (s.downloads_count || 0) * 4 + (s.view_count || 0))),
    );

    const scored: ScoredCandidate[] = candidates.map((song) => {
      const catKey = (song.category || '').trim().toUpperCase();
      const artKey = (song.artist || '').trim().toUpperCase();
      const upKey = (song.uploader_id || '').trim().toUpperCase();

      const catMatch = (profile.categoryWeights.get(catKey) || 0) / maxCat;
      const artMatch = (profile.artistWeights.get(artKey) || 0) / maxArt;
      const upMatch = (profile.uploaderWeights.get(upKey) || 0) / maxUp;
      const contentScore = 0.55 * catMatch + 0.30 * artMatch + 0.15 * upMatch;

      const collabScore = (collabSongScores.get(song.id) || 0) / maxCollab;

      const rawPop = Math.log1p((song.likes || 0) * 3 + (song.downloads_count || 0) * 4 + (song.view_count || 0));
      const popScore = rawPop / maxRawPop;
      const freshScore = this.timeDecay(song.createdAt);
      const trendingScore = 0.7 * popScore + 0.3 * freshScore;

      let finalScore = profile.hasActivity
        ? 0.45 * contentScore + 0.35 * collabScore + 0.20 * trendingScore
        : trendingScore;

      // Slight novelty boost for songs the user hasn't already added to a repertoire
      if (profile.repertoireSongIds.has(song.id)) {
        finalScore *= 0.65;
      } else if (profile.ownedSongIds.has(song.id)) {
        finalScore *= 0.4;
      }

      // Deterministic fallback reason
      let reason = 'Popular across InotaVault';
      if (profile.hasActivity) {
        if (collabScore >= 0.35) {
          reason = 'Often paired by choirs with similar taste';
        } else if (artMatch >= 0.35 && song.artist) {
          reason = `More from ${song.artist}`;
        } else if (catMatch >= 0.35 && song.category) {
          reason = `Matches your interest in ${song.category}`;
        } else if (freshScore >= 0.7) {
          reason = 'Recently added to the vault';
        }
      } else if (freshScore >= 0.75) {
        reason = 'New addition to InotaVault';
      }

      return { song, score: finalScore, reason };
    });

    const stage1Pool = this.applyDiversity(scored, Math.min(24, Math.max(clampedLimit * 3, 12)));
    const topFallback = stage1Pool.slice(0, clampedLimit);

    // Stage 2: Groq LLM Reranking & Reason Generation
    const groqResult = await this.rerankWithGroq({
      mode: 'user',
      limit: clampedLimit,
      candidates: stage1Pool,
      tasteSummary: {
        topCategories: [...profile.categoryWeights.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([k]) => k),
        topArtists: [...profile.artistWeights.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([k]) => k),
        eventTypes: profile.eventTypes,
        recentSongs: profile.recentSongSummaries,
        hasActivity: profile.hasActivity,
      },
    });

    const finalSongs: RecommendedSongDto[] = groqResult
      ? groqResult.map((item) => this.toDto(item.song, item.score, item.reason))
      : topFallback.map((item) => this.toDto(item.song, item.score, item.reason));

    const response: RecommendationsResponse = {
      songs: finalSongs,
      poweredBy: groqResult ? 'groq' : 'hybrid',
      strategy: profile.hasActivity ? 'personalized' : 'trending',
      generatedAt: new Date().toISOString(),
      cached: false,
    };

    this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data: response });
    return response;
  }

  async getFeed(
    userId: string | null,
    category = 'all',
    limit = 6,
    refresh = false,
  ): Promise<RecommendationsResponse> {
    const clampedLimit = Math.max(1, Math.min(20, limit || 6));
    const normalizedCat = (category || 'all').trim().toUpperCase();
    const isFiltered = normalizedCat !== 'ALL';
    const cacheKey = `feed:${userId || 'anon'}:${normalizedCat}:${clampedLimit}`;

    if (!refresh) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return { ...hit.data, cached: true };
      }
    }

    const [allSongs, likes, comments, interactions, repertoires] = await Promise.all([
      this.songRepo.find(),
      this.likeRepo.find(),
      this.commentRepo.find(),
      this.interactionRepo.find(),
      this.repertoireRepo.find({ relations: ['sections', 'sections.songs'] }),
    ]);

    const poolSongs = isFiltered
      ? allSongs.filter((s) => (s.category || '').trim().toUpperCase() === normalizedCat)
      : allSongs;

    if (poolSongs.length === 0) {
      return {
        songs: [],
        poweredBy: 'hybrid',
        strategy: userId ? 'personalized' : 'trending',
        generatedAt: new Date().toISOString(),
        cached: false,
      };
    }

    // Live platform-wide activity score per song (time-decayed likes, comments, interactions, repertoire saves)
    const activityScoreMap = new Map<string, number>();
    const addActivity = (songId: string | null | undefined, weight: number, date?: Date | string | null) => {
      if (!songId) return;
      const decayed = weight * (0.35 + 0.65 * this.timeDecay(date));
      activityScoreMap.set(songId, (activityScoreMap.get(songId) || 0) + decayed);
    };
    for (const l of likes) addActivity(l.song_id, 3, l.createdAt);
    for (const c of comments) addActivity(c.song_id, 3.5, c.createdAt);
    for (const i of interactions) {
      const act = (i.action || '').toLowerCase();
      const w = act === 'download' || act === 'share' ? 4 : act === 'play' ? 2 : 1;
      addActivity(i.song_id, w, i.created_at);
    }
    for (const r of repertoires) {
      for (const sec of r.sections || []) {
        for (const rs of sec.songs || []) addActivity(rs.song_id, 5, r.updatedAt || r.createdAt);
      }
    }

    const songsById = new Map(allSongs.map((s) => [s.id, s]));
    const profile = userId
      ? this.buildTasteProfile(userId, songsById, allSongs, likes, comments, interactions, repertoires)
      : null;

    const maxAct = Math.max(1, this.maxMapVal(activityScoreMap));
    const maxRawPop = Math.max(
      1,
      ...poolSongs.map((s) => Math.log1p((s.likes || 0) * 3 + (s.downloads_count || 0) * 4 + (s.view_count || 0))),
    );

    const coOcc = this.buildCoOccurrenceMap(repertoires);
    const collabSongScores = new Map<string, number>();
    if (profile?.hasActivity && userId) {
      const userSongSets = new Map<string, Set<string>>();
      const addUS = (uid?: string | null, sid?: string | null) => {
        if (!uid || !sid) return;
        if (!userSongSets.has(uid)) userSongSets.set(uid, new Set());
        userSongSets.get(uid)!.add(sid);
      };
      for (const l of likes) addUS(l.user_id, l.song_id);
      for (const c of comments) addUS(c.user_id, c.song_id);
      for (const r of repertoires) {
        for (const sec of r.sections || []) {
          for (const rs of sec.songs || []) addUS(r.user_id, rs.song_id);
        }
      }
      const mySet = new Set<string>([...profile.engagedSongIds, ...profile.ownedSongIds]);
      for (const [otherUid, otherSet] of userSongSets.entries()) {
        if (otherUid === userId) continue;
        let overlap = 0;
        for (const sid of mySet) {
          if (otherSet.has(sid)) overlap++;
        }
        if (overlap === 0) continue;
        const sim = overlap / Math.sqrt(Math.max(1, mySet.size * otherSet.size));
        for (const sid of otherSet) {
          if (!profile.ownedSongIds.has(sid)) {
            collabSongScores.set(sid, (collabSongScores.get(sid) || 0) + sim);
          }
        }
      }
      for (const sid of profile.repertoireSongIds) {
        const neighbors = coOcc.get(sid);
        if (!neighbors) continue;
        for (const [nid, cnt] of neighbors.entries()) {
          if (!profile.repertoireSongIds.has(nid)) {
            collabSongScores.set(nid, (collabSongScores.get(nid) || 0) + cnt * 0.6);
          }
        }
      }
    }

    const maxCat = profile ? Math.max(1, this.maxMapVal(profile.categoryWeights)) : 1;
    const maxArt = profile ? Math.max(1, this.maxMapVal(profile.artistWeights)) : 1;
    const maxUp = profile ? Math.max(1, this.maxMapVal(profile.uploaderWeights)) : 1;
    const maxCollab = Math.max(1, this.maxMapVal(collabSongScores));

    const scored: ScoredCandidate[] = poolSongs.map((song) => {
      const liveActScore = (activityScoreMap.get(song.id) || 0) / maxAct;
      const rawPop = Math.log1p((song.likes || 0) * 3 + (song.downloads_count || 0) * 4 + (song.view_count || 0));
      const popScore = rawPop / maxRawPop;
      const freshScore = this.timeDecay(song.createdAt);
      const trendingScore = 0.50 * liveActScore + 0.30 * popScore + 0.20 * freshScore;

      let finalScore = trendingScore;
      let reason = liveActScore >= 0.4 ? 'Trending from recent activity' : freshScore >= 0.7 ? 'Recently added to InotaVault' : 'Popular across InotaVault';

      if (profile?.hasActivity) {
        const catKey = (song.category || '').trim().toUpperCase();
        const artKey = (song.artist || '').trim().toUpperCase();
        const upKey = (song.uploader_id || '').trim().toUpperCase();
        const catMatch = (profile.categoryWeights.get(catKey) || 0) / maxCat;
        const artMatch = (profile.artistWeights.get(artKey) || 0) / maxArt;
        const upMatch = (profile.uploaderWeights.get(upKey) || 0) / maxUp;
        const contentScore = 0.55 * catMatch + 0.30 * artMatch + 0.15 * upMatch;
        const collabScore = (collabSongScores.get(song.id) || 0) / maxCollab;

        finalScore = 0.40 * contentScore + 0.30 * collabScore + 0.30 * trendingScore;

        if (collabScore >= 0.35) {
          reason = 'Popular with choirs like yours';
        } else if (artMatch >= 0.35 && song.artist) {
          reason = `Matches your affinity for ${song.artist}`;
        } else if (catMatch >= 0.35 && song.category) {
          reason = `Based on your activity in ${song.category}`;
        } else if (liveActScore >= 0.45) {
          reason = 'Trending from recent platform activity';
        }

        if (profile.ownedSongIds.has(song.id)) finalScore *= 0.55;
      }

      return { song, score: finalScore, reason };
    });

    const stage1Pool = this.applyDiversity(scored, Math.min(20, Math.max(clampedLimit * 3, 10)));
    const groqResult = await this.rerankWithGroq({
      mode: 'user',
      limit: clampedLimit,
      candidates: stage1Pool,
      tasteSummary: profile?.hasActivity
        ? {
            topCategories: [...profile.categoryWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
            topArtists: [...profile.artistWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
            eventTypes: profile.eventTypes,
            recentSongs: profile.recentSongSummaries,
            hasActivity: true,
          }
        : {
            topCategories: isFiltered ? [normalizedCat] : [],
            topArtists: [],
            eventTypes: ['Trending community picks from recent activity'],
            recentSongs: [],
            hasActivity: false,
          },
    });

    const finalSongs = (groqResult || stage1Pool.slice(0, clampedLimit)).map((item) =>
      this.toDto(item.song, item.score, item.reason),
    );

    const response: RecommendationsResponse = {
      songs: finalSongs,
      poweredBy: groqResult ? 'groq' : 'hybrid',
      strategy: profile?.hasActivity ? 'personalized' : 'trending',
      generatedAt: new Date().toISOString(),
      cached: false,
    };

    this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data: response });
    return response;
  }

  async getForYouFeed(
    userId: string | null,
    category = 'all',
    page = 1,
    limit = 6,
    refresh = false,
  ): Promise<{
    paginatedSong: RecommendedSongDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    poweredBy: 'groq' | 'hybrid';
    strategy: 'personalized' | 'trending';
    generatedAt: string;
    cached: boolean;
  }> {
    const safePage = Math.max(1, page || 1);
    const safeLimit = Math.max(1, Math.min(24, limit || 6));
    const normalizedCat = (category || 'all').trim().toUpperCase();
    const isFiltered = normalizedCat !== 'ALL';
    const cacheKey = `for-you:${userId || 'anon'}:${normalizedCat}`;

    let ranked: RecommendedSongDto[];
    let poweredBy: 'groq' | 'hybrid' = 'hybrid';
    let strategy: 'personalized' | 'trending' = 'trending';
    let generatedAt = new Date().toISOString();
    let cached = false;

    const hit = !refresh ? this.cache.get(cacheKey) : undefined;
    if (hit && hit.expiresAt > Date.now()) {
      ranked = hit.data.songs;
      poweredBy = hit.data.poweredBy;
      strategy = hit.data.strategy === 'personalized' ? 'personalized' : 'trending';
      generatedAt = hit.data.generatedAt;
      cached = true;
    } else {
      const [allSongs, likes, comments, interactions, repertoires] = await Promise.all([
        this.songRepo.find(),
        this.likeRepo.find(),
        this.commentRepo.find(),
        this.interactionRepo.find(),
        this.repertoireRepo.find({ relations: ['sections', 'sections.songs'] }),
      ]);

      const poolSongs = isFiltered
        ? allSongs.filter((s) => (s.category || '').trim().toUpperCase() === normalizedCat)
        : allSongs;

      if (poolSongs.length === 0) {
        return {
          paginatedSong: [],
          total: 0,
          page: safePage,
          limit: safeLimit,
          totalPages: 0,
          poweredBy: 'hybrid',
          strategy: userId ? 'personalized' : 'trending',
          generatedAt,
          cached: false,
        };
      }

      // Live platform-wide activity score per song
      const activityScoreMap = new Map<string, number>();
      const addActivity = (songId: string | null | undefined, weight: number, date?: Date | string | null) => {
        if (!songId) return;
        const decayed = weight * (0.35 + 0.65 * this.timeDecay(date));
        activityScoreMap.set(songId, (activityScoreMap.get(songId) || 0) + decayed);
      };
      for (const l of likes) addActivity(l.song_id, 3, l.createdAt);
      for (const c of comments) addActivity(c.song_id, 3.5, c.createdAt);
      for (const i of interactions) {
        const act = (i.action || '').toLowerCase();
        const w = act === 'download' || act === 'share' ? 4 : act === 'play' ? 2 : 1;
        addActivity(i.song_id, w, i.created_at);
      }
      for (const r of repertoires) {
        for (const sec of r.sections || []) {
          for (const rs of sec.songs || []) addActivity(rs.song_id, 5, r.updatedAt || r.createdAt);
        }
      }

      const songsById = new Map(allSongs.map((s) => [s.id, s]));
      const profile = userId
        ? this.buildTasteProfile(userId, songsById, allSongs, likes, comments, interactions, repertoires)
        : null;

      // Track songs the user viewed very recently (last 2 hours) to gently rotate fresh discoveries higher
      const recentlyViewedIds = new Set<string>();
      if (userId) {
        const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
        for (const i of interactions) {
          if (i.user_id === userId && (i.action || '').toLowerCase() === 'view') {
            if (i.created_at && new Date(i.created_at).getTime() >= twoHoursAgo) {
              recentlyViewedIds.add(i.song_id);
            }
          }
        }
      }

      const maxAct = Math.max(1, this.maxMapVal(activityScoreMap));
      const maxRawPop = Math.max(
        1,
        ...poolSongs.map((s) => Math.log1p((s.likes || 0) * 3 + (s.downloads_count || 0) * 4 + (s.view_count || 0))),
      );

      // Collaborative filtering signals for authenticated users
      const coOcc = this.buildCoOccurrenceMap(repertoires);
      const collabSongScores = new Map<string, number>();
      if (profile?.hasActivity && userId) {
        const userSongSets = new Map<string, Set<string>>();
        const addUS = (uid?: string | null, sid?: string | null) => {
          if (!uid || !sid) return;
          if (!userSongSets.has(uid)) userSongSets.set(uid, new Set());
          userSongSets.get(uid)!.add(sid);
        };
        for (const l of likes) addUS(l.user_id, l.song_id);
        for (const c of comments) addUS(c.user_id, c.song_id);
        for (const r of repertoires) {
          for (const sec of r.sections || []) {
            for (const rs of sec.songs || []) addUS(r.user_id, rs.song_id);
          }
        }
        const mySet = new Set<string>([...profile.engagedSongIds, ...profile.ownedSongIds]);
        for (const [otherUid, otherSet] of userSongSets.entries()) {
          if (otherUid === userId) continue;
          let overlap = 0;
          for (const sid of mySet) {
            if (otherSet.has(sid)) overlap++;
          }
          if (overlap === 0) continue;
          const sim = overlap / Math.sqrt(Math.max(1, mySet.size * otherSet.size));
          for (const sid of otherSet) {
            collabSongScores.set(sid, (collabSongScores.get(sid) || 0) + sim);
          }
        }
        for (const sid of profile.repertoireSongIds) {
          const neighbors = coOcc.get(sid);
          if (!neighbors) continue;
          for (const [nid, cnt] of neighbors.entries()) {
            collabSongScores.set(nid, (collabSongScores.get(nid) || 0) + cnt * 0.6);
          }
        }
      }

      const maxCat = profile ? Math.max(1, this.maxMapVal(profile.categoryWeights)) : 1;
      const maxArt = profile ? Math.max(1, this.maxMapVal(profile.artistWeights)) : 1;
      const maxUp = profile ? Math.max(1, this.maxMapVal(profile.uploaderWeights)) : 1;
      const maxCollab = Math.max(1, this.maxMapVal(collabSongScores));

      const scored: ScoredCandidate[] = poolSongs.map((song) => {
        const liveActScore = (activityScoreMap.get(song.id) || 0) / maxAct;
        const rawPop = Math.log1p((song.likes || 0) * 3 + (song.downloads_count || 0) * 4 + (song.view_count || 0));
        const popScore = rawPop / maxRawPop;
        const freshScore = this.timeDecay(song.createdAt);
        const trendingScore = 0.50 * liveActScore + 0.30 * popScore + 0.20 * freshScore;

        let finalScore = trendingScore;
        let reason =
          liveActScore >= 0.4
            ? 'Trending from recent activity'
            : freshScore >= 0.7
              ? 'New in the archive'
              : 'Popular with choirs';

        if (profile?.hasActivity) {
          const catKey = (song.category || '').trim().toUpperCase();
          const artKey = (song.artist || '').trim().toUpperCase();
          const upKey = (song.uploader_id || '').trim().toUpperCase();
          const catMatch = (profile.categoryWeights.get(catKey) || 0) / maxCat;
          const artMatch = (profile.artistWeights.get(artKey) || 0) / maxArt;
          const upMatch = (profile.uploaderWeights.get(upKey) || 0) / maxUp;
          const contentScore = 0.55 * catMatch + 0.30 * artMatch + 0.15 * upMatch;
          const collabScore = (collabSongScores.get(song.id) || 0) / maxCollab;

          finalScore = 0.45 * contentScore + 0.30 * collabScore + 0.25 * trendingScore;

          // Keep feed feeling fresh like YouTube/TikTok: gently push recently viewed / owned songs slightly down
          if (profile.ownedSongIds.has(song.id)) {
            finalScore *= 0.65;
          } else if (recentlyViewedIds.has(song.id)) {
            finalScore *= 0.82;
          }

          if (collabScore >= 0.35) {
            reason = 'Liked by choirs with similar taste';
          } else if (artMatch >= 0.35 && song.artist) {
            reason = `Because you like ${song.artist}`;
          } else if (catMatch >= 0.35 && song.category) {
            reason = `Because you explore ${song.category}`;
          } else if (liveActScore >= 0.45) {
            reason = 'Trending right now';
          } else if (freshScore >= 0.7) {
            reason = 'Fresh discovery for you';
          }
        }

        return { song, score: finalScore, reason };
      });

      // On refresh, rotate previously shown Page 1 songs down and add light jitter
      // among relevant picks so every refresh gives a fresh, different list (YouTube/TikTok feel)
      const prevShown = this.shownHistory.get(cacheKey) || new Set<string>();
      let orderedCandidates: ScoredCandidate[];

      if (refresh) {
        let unseenCount = poolSongs.filter((s) => !prevShown.has(s.id)).length;
        // Once the user has cycled through nearly the whole catalog, reset history and reshuffle
        if (unseenCount < Math.min(safeLimit, poolSongs.length)) {
          prevShown.clear();
          unseenCount = poolSongs.length;
        }

        const jittered = scored.map((c) => {
          const wasShown = prevShown.has(c.song.id);
          // Controlled jitter keeps relevant songs high while rotating the order every refresh
          const jitter = Math.random() * 0.28;
          return {
            ...c,
            score: wasShown ? c.score * 0.25 + jitter * 0.2 : c.score + jitter,
          };
        });
        orderedCandidates = this.applyDiversity(jittered, jittered.length);
      } else {
        orderedCandidates = this.applyDiversity(scored, scored.length);
      }

      const topSliceCount = Math.min(18, orderedCandidates.length);
      const topSlice = orderedCandidates.slice(0, topSliceCount);
      const restSlice = orderedCandidates.slice(topSliceCount);

      const groqTop = await this.rerankWithGroq({
        mode: 'user',
        limit: Math.min(safeLimit, topSliceCount),
        candidates: topSlice.slice(0, Math.min(12, topSliceCount)),
        temperature: refresh ? 0.65 : 0.3,
        tasteSummary: profile?.hasActivity
          ? {
              topCategories: [...profile.categoryWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
              topArtists: [...profile.artistWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k),
              eventTypes: profile.eventTypes,
              recentSongs: profile.recentSongSummaries,
              hasActivity: true,
            }
          : {
              topCategories: isFiltered ? [normalizedCat] : [],
              topArtists: [],
              eventTypes: ['Full community For You discovery feed'],
              recentSongs: [],
              hasActivity: false,
            },
      });

      let fullOrdered: ScoredCandidate[];
      if (groqTop) {
        const pickedIds = new Set(groqTop.map((g) => g.song.id));
        fullOrdered = [
          ...groqTop,
          ...topSlice.filter((c) => !pickedIds.has(c.song.id)),
          ...restSlice,
        ];
        poweredBy = 'groq';
      } else {
        fullOrdered = orderedCandidates;
        poweredBy = 'hybrid';
      }

      // Record Page 1 song IDs so the next refresh serves a different set
      const newPage1Ids = fullOrdered.slice(0, safeLimit).map((item) => item.song.id);
      if (refresh) {
        newPage1Ids.forEach((id) => prevShown.add(id));
        this.shownHistory.set(cacheKey, prevShown);
      } else {
        this.shownHistory.set(cacheKey, new Set(newPage1Ids));
      }

      strategy = profile?.hasActivity ? 'personalized' : 'trending';
      ranked = fullOrdered.map((item) => this.toDto(item.song, item.score, item.reason));
      generatedAt = new Date().toISOString();

      this.cache.set(cacheKey, {
        expiresAt: Date.now() + CACHE_TTL_MS,
        data: { songs: ranked, poweredBy, strategy, generatedAt, cached: false },
      });
    }

    const total = ranked.length;
    const totalPages = Math.ceil(total / safeLimit);
    const startIndex = (safePage - 1) * safeLimit;
    const paginatedSong = ranked.slice(startIndex, startIndex + safeLimit);

    return {
      paginatedSong,
      total,
      page: safePage,
      limit: safeLimit,
      totalPages,
      poweredBy,
      strategy,
      generatedAt,
      cached,
    };
  }

  async getSimilarSongs(songId: string, userId: string | null, limit = 5): Promise<RecommendationsResponse> {
    const clampedLimit = Math.max(1, Math.min(12, limit || 5));
    const cacheKey = `similar:${songId}:${userId || 'anon'}:${clampedLimit}`;

    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      return { ...hit.data, cached: true };
    }

    const [allSongs, repertoires, likes, comments, interactions] = await Promise.all([
      this.songRepo.find(),
      this.repertoireRepo.find({ relations: ['sections', 'sections.songs'] }),
      userId ? this.likeRepo.find({ where: { user_id: userId } }) : Promise.resolve([]),
      userId ? this.commentRepo.find({ where: { user_id: userId } }) : Promise.resolve([]),
      userId ? this.interactionRepo.find({ where: { user_id: userId } }) : Promise.resolve([]),
    ]);

    const target = allSongs.find((s) => s.id === songId);
    if (!target) {
      return {
        songs: [],
        poweredBy: 'hybrid',
        strategy: 'similar',
        generatedAt: new Date().toISOString(),
        cached: false,
      };
    }

    const songsById = new Map(allSongs.map((s) => [s.id, s]));
    const coOcc = this.buildCoOccurrenceMap(repertoires);
    const targetNeighbors = coOcc.get(songId) || new Map<string, number>();
    const maxCo = Math.max(1, this.maxMapVal(targetNeighbors));
    const maxPop = Math.max(
      1,
      ...allSongs.map((s) => Math.log1p((s.likes || 0) * 3 + (s.downloads_count || 0) * 4 + (s.view_count || 0))),
    );

    const profile = userId
      ? this.buildTasteProfile(userId, songsById, allSongs, likes, comments, interactions, repertoires)
      : null;
    const maxCat = profile ? Math.max(1, this.maxMapVal(profile.categoryWeights)) : 1;

    const candidates = allSongs.filter((s) => s.id !== songId);
    const scored: ScoredCandidate[] = candidates.map((song) => {
      const sameCat = (song.category || '').toUpperCase() === (target.category || '').toUpperCase() ? 1 : 0;
      const sameArt =
        target.artist && song.artist && song.artist.trim().toUpperCase() === target.artist.trim().toUpperCase()
          ? 1
          : 0;
      const sameUploader = song.uploader_id === target.uploader_id ? 1 : 0;
      const coScore = (targetNeighbors.get(song.id) || 0) / maxCo;
      const popScore = Math.log1p((song.likes || 0) * 3 + (song.downloads_count || 0) * 4 + (song.view_count || 0)) / maxPop;
      const userCatBoost = profile
        ? (profile.categoryWeights.get((song.category || '').toUpperCase()) || 0) / maxCat
        : 0;

      const score =
        0.35 * sameCat +
        0.25 * sameArt +
        0.25 * coScore +
        0.05 * sameUploader +
        0.10 * popScore +
        0.10 * userCatBoost;

      let reason = 'Recommended next song';
      if (coScore > 0) {
        reason = 'Often paired in the same repertoire';
      } else if (sameArt && target.artist) {
        reason = `Also by ${target.artist}`;
      } else if (sameCat && target.category) {
        reason = `Same section: ${target.category}`;
      } else if (popScore >= 0.6) {
        reason = 'Popular in the archive';
      }

      return { song, score, reason };
    });

    const pool = this.applyDiversity(scored, Math.min(14, Math.max(clampedLimit * 2, 10)));
    const groqResult = await this.rerankWithGroq({
      mode: 'similar',
      limit: clampedLimit,
      candidates: pool,
      targetSong: target,
    });

    const finalSongs = (groqResult || pool.slice(0, clampedLimit)).map((item) =>
      this.toDto(item.song, item.score, item.reason),
    );

    const response: RecommendationsResponse = {
      songs: finalSongs,
      poweredBy: groqResult ? 'groq' : 'hybrid',
      strategy: 'similar',
      generatedAt: new Date().toISOString(),
      cached: false,
    };

    this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data: response });
    return response;
  }

  private async rerankWithGroq(params: {
    mode: 'user' | 'similar';
    limit: number;
    candidates: ScoredCandidate[];
    temperature?: number;
    tasteSummary?: {
      topCategories: string[];
      topArtists: string[];
      eventTypes: string[];
      recentSongs: string[];
      hasActivity: boolean;
    };
    targetSong?: Song;
  }): Promise<ScoredCandidate[] | null> {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey || params.candidates.length === 0) {
      return null;
    }

    const primaryModel = process.env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
    const modelsToTry = [...new Set([primaryModel, 'openai/gpt-oss-20b'])];
    const candidateById = new Map(params.candidates.map((c) => [c.song.id, c]));

    const compactCandidates = params.candidates.map((c) => ({
      id: c.song.id,
      name: c.song.name,
      artist: c.song.artist || 'Unknown',
      category: c.song.category || 'GENERAL',
      description: (c.song.description || '').slice(0, 80),
      likes: c.song.likes || 0,
      views: c.song.view_count || 0,
      baseScore: Number(c.score.toFixed(3)),
    }));

    const systemPrompt =
      'You are a liturgical and choral music curator for InotaVault (a music sheets archive featuring Kinyarwanda, Latin, French, and English choir songs). ' +
      'Select and rank the best matches using only song IDs from candidates. ' +
      'Keep each reason concise (4 to 8 words), specific, and helpful without mentioning scores or algorithms. ' +
      'Respond with valid JSON strictly matching: {"recommendations":[{"id":"...","reason":"..."}]}.';

    const userPrompt =
      params.mode === 'user'
        ? JSON.stringify({
            task: `Pick and rank the best ${params.limit} songs for this user, balancing personal relevance, liturgical/musical themes, and variety.`,
            userTaste: params.tasteSummary,
            candidates: compactCandidates,
          })
        : JSON.stringify({
            task: `Pick and rank the best ${params.limit} follow-up songs similar to or pairing well with the current song.`,
            currentSong: {
              name: params.targetSong?.name,
              artist: params.targetSong?.artist || 'Unknown',
              category: params.targetSong?.category || 'GENERAL',
              description: (params.targetSong?.description || '').slice(0, 120),
            },
            candidates: compactCandidates,
          });

    for (const model of modelsToTry) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), GROQ_TIMEOUT_MS);

      try {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: params.temperature ?? 0.3,
            max_tokens: 550,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          this.logger.warn(`Groq (${model}) returned ${res.status}: ${errText.slice(0, 180)}`);
          continue;
        }

        const data: any = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        if (!content || typeof content !== 'string') continue;

        const parsed = JSON.parse(content);
        const list = Array.isArray(parsed?.recommendations) ? parsed.recommendations : [];
        if (list.length === 0) continue;

        const picked: ScoredCandidate[] = [];
        const seen = new Set<string>();
        for (const item of list) {
          const id = typeof item?.id === 'string' ? item.id : '';
          if (!id || seen.has(id)) continue;
          const match = candidateById.get(id);
          if (!match) continue;
          seen.add(id);
          const rawReason = typeof item?.reason === 'string' ? item.reason.trim() : '';
          picked.push({
            song: match.song,
            score: match.score,
            reason: rawReason ? rawReason.slice(0, 90) : match.reason,
          });
          if (picked.length >= params.limit) break;
        }

        // Backfill if Groq returned fewer valid unique candidates than requested
        for (const c of params.candidates) {
          if (picked.length >= params.limit) break;
          if (!seen.has(c.song.id)) {
            seen.add(c.song.id);
            picked.push(c);
          }
        }

        if (picked.length > 0) return picked;
      } catch (err: any) {
        this.logger.warn(`Groq (${model}) rerank failed: ${err?.message || err}`);
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }
}
