import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { createHash } from 'crypto';
import type { Request } from 'express';
import { SiteVisit } from './entities/site-visit.entity';
import { TrackVisitDto } from './dto/track-visit.dto';

interface GeoInfo {
  country: string | null;
  countryCode: string | null;
  region: string | null;
  city: string | null;
  timezone: string | null;
}

interface GeoCacheEntry {
  data: GeoInfo;
  expiresAt: number;
}

export interface VisitorQueryParams {
  range?: string;
  search?: string;
  page?: number;
  limit?: number;
}

const GEO_TTL_MS = 6 * 60 * 60 * 1000;
const GEO_CACHE_MAX = 2000;

@Injectable()
export class AnalyticsService implements OnModuleInit {
  private readonly logger = new Logger(AnalyticsService.name);
  private readonly geoCache = new Map<string, GeoCacheEntry>();

  constructor(
    @InjectRepository(SiteVisit)
    private readonly visitRepo: Repository<SiteVisit>,
    private readonly dataSource: DataSource,
  ) {}

  async onModuleInit() {
    try {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS "site_visit" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          "visitorKey" varchar(64) NOT NULL,
          "sessionId" varchar(64),
          "path" varchar(512) NOT NULL,
          "referrer" varchar(512),
          "ipMasked" varchar(64),
          "country" varchar(100),
          "countryCode" varchar(8),
          "region" varchar(120),
          "city" varchar(120),
          "timezone" varchar(64),
          "device" varchar(32),
          "browser" varchar(64),
          "os" varchar(64),
          "userId" varchar(64),
          "visitedAt" timestamptz NOT NULL DEFAULT now()
        );
      `);
      await this.dataSource.query(
        `CREATE INDEX IF NOT EXISTS "IDX_site_visit_visited_at" ON "site_visit" ("visitedAt");`,
      );
      await this.dataSource.query(
        `CREATE INDEX IF NOT EXISTS "IDX_site_visit_visitor_key" ON "site_visit" ("visitorKey");`,
      );
      await this.dataSource.query(
        `CREATE INDEX IF NOT EXISTS "IDX_site_visit_path" ON "site_visit" ("path");`,
      );
      await this.dataSource.query(
        `CREATE INDEX IF NOT EXISTS "IDX_site_visit_country" ON "site_visit" ("country");`,
      );
    } catch (err) {
      this.logger.warn(`Could not ensure site_visit table/indexes: ${err}`);
    }
  }

  private getHeader(req: Request, name: string): string | null {
    const val = req.headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0]?.trim() || null;
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }

  private normalizeIp(raw: string | null): string | null {
    if (!raw) return null;
    let ip = raw.trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    // Strip port if IPv4:port
    if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(ip)) {
      ip = ip.split(':')[0];
    }
    return ip || null;
  }

  private extractClientIp(req: Request): string | null {
    const cfIp = this.normalizeIp(this.getHeader(req, 'cf-connecting-ip'));
    if (cfIp) return cfIp;

    const realIp = this.normalizeIp(this.getHeader(req, 'x-real-ip'));
    if (realIp) return realIp;

    const forwarded = this.getHeader(req, 'x-forwarded-for');
    if (forwarded) {
      const parts = forwarded
        .split(',')
        .map((p) => this.normalizeIp(p))
        .filter((p): p is string => Boolean(p));
      const publicIp = parts.find((p) => !this.isPrivateIp(p));
      if (publicIp) return publicIp;
      if (parts[0]) return parts[0];
    }

    return this.normalizeIp(req.ip || req.socket?.remoteAddress || null);
  }

  private isPrivateIp(ip: string): boolean {
    if (!ip) return true;
    if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
    if (/^10\./.test(ip)) return true;
    if (/^192\.168\./.test(ip)) return true;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
    if (/^169\.254\./.test(ip)) return true;
    if (/^fc|^fd|^fe80:/i.test(ip)) return true;
    return false;
  }

  private maskIp(ip: string | null): string | null {
    if (!ip) return null;
    if (ip.includes('.')) {
      const parts = ip.split('.');
      if (parts.length === 4) {
        return `${parts[0]}.${parts[1]}.x.x`;
      }
    }
    if (ip.includes(':')) {
      const parts = ip.split(':').filter(Boolean);
      return parts.slice(0, 3).join(':') + '::';
    }
    return null;
  }

  private parseUserAgent(ua: string | null): { device: string; browser: string; os: string } {
    if (!ua) return { device: 'Unknown', browser: 'Unknown', os: 'Unknown' };
    const lower = ua.toLowerCase();

    let device = 'Desktop';
    if (/bot|crawl|spider|slurp|curl|wget|uptime|healthcheck|monitoring/i.test(ua)) {
      device = 'Bot';
    } else if (/ipad|tablet|playbook|silk/i.test(ua) || (lower.includes('android') && !lower.includes('mobile'))) {
      device = 'Tablet';
    } else if (/mobi|iphone|ipod|android|blackberry|windows phone/i.test(ua)) {
      device = 'Mobile';
    }

    let browser = 'Other';
    if (lower.includes('edg/')) browser = 'Edge';
    else if (lower.includes('opr/') || lower.includes('opera')) browser = 'Opera';
    else if (lower.includes('samsungbrowser')) browser = 'Samsung Internet';
    else if (lower.includes('firefox/')) browser = 'Firefox';
    else if (lower.includes('chrome/') || lower.includes('crios/')) browser = 'Chrome';
    else if (lower.includes('safari/') && !lower.includes('chrome')) browser = 'Safari';

    let os = 'Other';
    if (lower.includes('windows')) os = 'Windows';
    else if (lower.includes('iphone') || lower.includes('ipad') || lower.includes('ipod')) os = 'iOS';
    else if (lower.includes('android')) os = 'Android';
    else if (lower.includes('mac os x') || lower.includes('macintosh')) os = 'macOS';
    else if (lower.includes('linux')) os = 'Linux';

    return { device, browser, os };
  }

  private extractHeaderGeo(req: Request): GeoInfo | null {
    const countryCode =
      this.getHeader(req, 'cf-ipcountry') ||
      this.getHeader(req, 'x-vercel-ip-country') ||
      this.getHeader(req, 'x-country-code');
    if (!countryCode || countryCode === 'XX' || countryCode === 'T1') return null;

    const rawCity =
      this.getHeader(req, 'cf-ipcity') ||
      this.getHeader(req, 'x-vercel-ip-city') ||
      this.getHeader(req, 'x-city');
    const region =
      this.getHeader(req, 'cf-region') ||
      this.getHeader(req, 'x-vercel-ip-country-region');
    const timezone =
      this.getHeader(req, 'cf-timezone') ||
      this.getHeader(req, 'x-vercel-ip-timezone');

    let city: string | null = rawCity;
    if (rawCity) {
      try {
        city = decodeURIComponent(rawCity);
      } catch {
        city = rawCity;
      }
    }

    let country: string | null = countryCode.toUpperCase();
    try {
      const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
      country = displayNames.of(countryCode.toUpperCase()) || countryCode.toUpperCase();
    } catch {
      country = countryCode.toUpperCase();
    }

    return {
      country,
      countryCode: countryCode.toUpperCase().slice(0, 8),
      region: region ? region.slice(0, 120) : null,
      city: city ? city.slice(0, 120) : null,
      timezone: timezone ? timezone.slice(0, 64) : null,
    };
  }

  private async lookupGeo(ip: string | null, req: Request): Promise<GeoInfo> {
    const headerGeo = this.extractHeaderGeo(req);
    if (headerGeo && headerGeo.city) return headerGeo;

    if (!ip || this.isPrivateIp(ip)) {
      return (
        headerGeo || {
          country: 'Local Network',
          countryCode: null,
          region: null,
          city: 'Localhost',
          timezone: null,
        }
      );
    }

    const cached = this.geoCache.get(ip);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }

    let geo: GeoInfo = headerGeo || {
      country: 'Unknown',
      countryCode: null,
      region: null,
      city: null,
      timezone: null,
    };

    try {
      const res = await fetch(
        `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country,country_code,region,city,timezone`,
        { signal: AbortSignal.timeout(2500) },
      );
      if (res.ok) {
        const json: any = await res.json();
        if (json?.success) {
          geo = {
            country: typeof json.country === 'string' ? json.country.slice(0, 100) : geo.country,
            countryCode:
              typeof json.country_code === 'string'
                ? json.country_code.toUpperCase().slice(0, 8)
                : geo.countryCode,
            region: typeof json.region === 'string' ? json.region.slice(0, 120) : geo.region,
            city: typeof json.city === 'string' ? json.city.slice(0, 120) : geo.city,
            timezone:
              typeof json.timezone?.id === 'string'
                ? json.timezone.id.slice(0, 64)
                : geo.timezone,
          };
        }
      }
    } catch {
      // Non-fatal: keep header/unknown geo
    }

    if (this.geoCache.size >= GEO_CACHE_MAX) {
      const oldestKey = this.geoCache.keys().next().value;
      if (oldestKey) this.geoCache.delete(oldestKey);
    }
    this.geoCache.set(ip, { data: geo, expiresAt: Date.now() + GEO_TTL_MS });

    return geo;
  }

  private buildVisitorKey(dto: TrackVisitDto, ip: string | null, ua: string | null): string {
    const seed = dto.visitorId?.trim() || `${ip || 'unknown'}|${ua || 'unknown'}`;
    return createHash('sha256').update(seed).digest('hex').slice(0, 32);
  }

  private sanitizePath(raw: string): string {
    const cleaned = (raw || '/').trim();
    if (!cleaned.startsWith('/')) return '/';
    return cleaned.slice(0, 512);
  }

  private sanitizeReferrer(raw?: string): string | null {
    if (!raw || !raw.trim()) return null;
    try {
      const url = new URL(raw.trim());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return `${url.origin}${url.pathname}`.slice(0, 512);
    } catch {
      return null;
    }
  }

  async trackVisit(dto: TrackVisitDto, req: Request, userId?: string | null): Promise<{ ok: true }> {
    const ua = this.getHeader(req, 'user-agent');
    const { device, browser, os } = this.parseUserAgent(ua);
    const ip = this.extractClientIp(req);
    const visitorKey = this.buildVisitorKey(dto, ip, ua);
    const path = this.sanitizePath(dto.path);
    const referrer = this.sanitizeReferrer(dto.referrer);
    const ipMasked = this.maskIp(ip);
    const sessionId = dto.sessionId?.trim().slice(0, 64) || null;

    // Persist asynchronously so tracking never slows down page loads
    void this.persistVisit({
      visitorKey,
      sessionId,
      path,
      referrer,
      ipMasked,
      ip,
      req,
      device,
      browser,
      os,
      userId: userId || null,
    });

    return { ok: true };
  }

  private async persistVisit(payload: {
    visitorKey: string;
    sessionId: string | null;
    path: string;
    referrer: string | null;
    ipMasked: string | null;
    ip: string | null;
    req: Request;
    device: string;
    browser: string;
    os: string;
    userId: string | null;
  }) {
    try {
      const geo = await this.lookupGeo(payload.ip, payload.req);
      const visit = this.visitRepo.create({
        visitorKey: payload.visitorKey,
        sessionId: payload.sessionId,
        path: payload.path,
        referrer: payload.referrer,
        ipMasked: payload.ipMasked,
        country: geo.country,
        countryCode: geo.countryCode,
        region: geo.region,
        city: geo.city,
        timezone: geo.timezone,
        device: payload.device,
        browser: payload.browser,
        os: payload.os,
        userId: payload.userId,
      });
      await this.visitRepo.save(visit);
    } catch (err) {
      this.logger.warn(`Failed to save site visit: ${err}`);
    }
  }

  private getRangeStart(range?: string): Date | null {
    const now = Date.now();
    switch (range) {
      case '24h':
        return new Date(now - 24 * 60 * 60 * 1000);
      case '7d':
        return new Date(now - 7 * 24 * 60 * 60 * 1000);
      case '30d':
        return new Date(now - 30 * 24 * 60 * 60 * 1000);
      case 'all':
      default:
        return null;
    }
  }

  async getVisitorAnalytics(params: VisitorQueryParams) {
    const range = params.range || '30d';
    const rangeStart = this.getRangeStart(range);
    const search = (params.search || '').trim();
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(10, Number(params.limit) || 25));

    const whereClause = rangeStart ? `WHERE "visitedAt" >= $1 AND "device" IS DISTINCT FROM 'Bot'` : `WHERE "device" IS DISTINCT FROM 'Bot'`;
    const rangeArgs = rangeStart ? [rangeStart.toISOString()] : [];

    const [
      summaryRows,
      dailyRows,
      countryRows,
      pageRows,
      deviceRows,
    ] = await Promise.all([
      this.dataSource.query(`
        SELECT
          COUNT(*)::int AS "totalVisits",
          COUNT(DISTINCT "visitorKey")::int AS "uniqueVisitors",
          COUNT(*) FILTER (WHERE "visitedAt" >= date_trunc('day', now()))::int AS "todayVisits",
          COUNT(DISTINCT "visitorKey") FILTER (WHERE "visitedAt" >= date_trunc('day', now()))::int AS "todayUnique",
          COUNT(*) FILTER (WHERE "visitedAt" >= now() - interval '7 days')::int AS "last7DaysVisits",
          COUNT(DISTINCT "visitorKey") FILTER (WHERE "visitedAt" >= now() - interval '7 days')::int AS "last7DaysUnique",
          COUNT(*) FILTER (WHERE "visitedAt" >= now() - interval '30 days')::int AS "last30DaysVisits",
          COUNT(DISTINCT "visitorKey") FILTER (WHERE "visitedAt" >= now() - interval '30 days')::int AS "last30DaysUnique"
        FROM "site_visit"
        WHERE "device" IS DISTINCT FROM 'Bot';
      `),
      this.dataSource.query(`
        SELECT
          to_char(date_trunc('day', "visitedAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS "date",
          COUNT(*)::int AS "visits",
          COUNT(DISTINCT "visitorKey")::int AS "uniqueVisitors"
        FROM "site_visit"
        WHERE "visitedAt" >= now() - interval '13 days'
          AND "device" IS DISTINCT FROM 'Bot'
        GROUP BY 1
        ORDER BY 1 ASC;
      `),
      this.dataSource.query(
        `
        SELECT
          COALESCE(NULLIF("country", ''), 'Unknown') AS "country",
          MAX("countryCode") AS "countryCode",
          COUNT(*)::int AS "visits",
          COUNT(DISTINCT "visitorKey")::int AS "uniqueVisitors"
        FROM "site_visit"
        ${whereClause}
        GROUP BY 1
        ORDER BY "visits" DESC
        LIMIT 10;
      `,
        rangeArgs,
      ),
      this.dataSource.query(
        `
        SELECT
          "path",
          COUNT(*)::int AS "visits",
          COUNT(DISTINCT "visitorKey")::int AS "uniqueVisitors"
        FROM "site_visit"
        ${whereClause}
        GROUP BY "path"
        ORDER BY "visits" DESC
        LIMIT 10;
      `,
        rangeArgs,
      ),
      this.dataSource.query(
        `
        SELECT
          COALESCE(NULLIF("device", ''), 'Unknown') AS "device",
          COUNT(*)::int AS "visits"
        FROM "site_visit"
        ${whereClause}
        GROUP BY 1
        ORDER BY "visits" DESC;
      `,
        rangeArgs,
      ),
    ]);

    // Build complete 14-day series including zero days
    const dailyMap = new Map<string, { visits: number; uniqueVisitors: number }>();
    for (const row of dailyRows) {
      dailyMap.set(row.date, {
        visits: Number(row.visits) || 0,
        uniqueVisitors: Number(row.uniqueVisitors) || 0,
      });
    }
    const dailyTrend: { date: string; visits: number; uniqueVisitors: number }[] = [];
    for (let i = 13; i >= 0; i--) {
      const d = new Date();
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() - i);
      const key = d.toISOString().slice(0, 10);
      const entry = dailyMap.get(key);
      dailyTrend.push({
        date: key,
        visits: entry?.visits ?? 0,
        uniqueVisitors: entry?.uniqueVisitors ?? 0,
      });
    }

    // Recent visits paginated + optional search + range filter
    const qb = this.visitRepo
      .createQueryBuilder('v')
      .where("v.device IS DISTINCT FROM 'Bot'");

    if (rangeStart) {
      qb.andWhere('v.visitedAt >= :rangeStart', { rangeStart });
    }
    if (search) {
      qb.andWhere(
        '(LOWER(v.path) LIKE :q OR LOWER(COALESCE(v.city, \'\')) LIKE :q OR LOWER(COALESCE(v.country, \'\')) LIKE :q OR LOWER(COALESCE(v.region, \'\')) LIKE :q OR LOWER(COALESCE(v.browser, \'\')) LIKE :q)',
        { q: `%${search.toLowerCase()}%` },
      );
    }

    const [items, total] = await qb
      .orderBy('v.visitedAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const summary = summaryRows[0] || {
      totalVisits: 0,
      uniqueVisitors: 0,
      todayVisits: 0,
      todayUnique: 0,
      last7DaysVisits: 0,
      last7DaysUnique: 0,
      last30DaysVisits: 0,
      last30DaysUnique: 0,
    };

    return {
      range,
      summary,
      dailyTrend,
      topCountries: countryRows,
      topPages: pageRows,
      devices: deviceRows,
      recentVisits: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        items: items.map((v) => ({
          id: v.id,
          visitorShortId: v.visitorKey.slice(0, 8),
          path: v.path,
          referrer: v.referrer,
          ipMasked: v.ipMasked,
          country: v.country,
          countryCode: v.countryCode,
          region: v.region,
          city: v.city,
          timezone: v.timezone,
          device: v.device,
          browser: v.browser,
          os: v.os,
          visitedAt: v.visitedAt,
        })),
      },
    };
  }
}
