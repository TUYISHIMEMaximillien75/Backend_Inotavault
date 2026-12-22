import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Song } from './entities/song.entity';
import { OcrService } from './ocr.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');

export interface DuplicateCandidate {
  id: string;
  name: string;
  artist: string | null;
  category: string;
  pdf_sheet: string | null;
  external_link: string | null;
  matchScore: number;
  matchType: 'exact' | 'high' | 'possible';
  reason: string;
}

export interface PdfAnalysisResult {
  isMusicNotation: boolean | 'uncertain';
  confidence: number;
  notationReason: string;
  isScanned: boolean;
  usedOcr: boolean;
  ocrConfidence: number | null;
  pageCount: number;
  extracted: {
    name: string;
    artist: string;
    album: string;
    category: string;
    description: string;
    releaseDate: string;
    external_link: string;
  };
  duplicates: DuplicateCandidate[];
  poweredBy: 'groq' | 'heuristic';
  signals: {
    creatorTool: string | null;
    detectedMusicFonts: string[];
    textLength: number;
    ocrPagesProcessed: number;
  };
}

const GROQ_TIMEOUT_MS = 10000;

const MUSIC_CREATOR_KEYWORDS = [
  'musescore',
  'finale',
  'sibelius',
  'dorico',
  'lilypond',
  'noteworthy',
  'flat.io',
  'noteflight',
  'musicxml',
  'harmony assistant',
  'capella',
  'guitar pro',
  'forte',
  'encore',
  'scorewriter',
  'soundslice',
];

const MUSIC_FONT_KEYWORDS = [
  'bravura',
  'leland',
  'maestro',
  'opus',
  'petrucci',
  'emmentaler',
  'gonville',
  'sonata',
  'feta',
  'helsinki',
  'inkpen',
  'musix',
  'petaluma',
  'sebastian',
  'edwin',
  'mscore',
  'jazz',
  'ashmusic',
  'bach',
  'beethoven',
  'engaver',
  'engraver',
];

const MUSIC_TEXT_PATTERNS = [
  /\b(soprano|alto|tenor|bass|satb|choir|chorus|korali|chorale)\b/i,
  /\b(refrain|inyikirizo|ibitero|igitero|verse|couplet|coda|da capo|d\.c\.|d\.s\.|fine)\b/i,
  /\b(allegro|andante|adagio|moderato|largo|vivace|piano|forte|cresc\.?|dim\.?|rit\.?|a tempo|bpm)\b/i,
  /\b(arr\.?|arrang|harmoniz|compos|musique|paroles|lyrics|music by|words by|melody)\b/i,
  /\b(do|re|mi|fa|sol|la|si|ti)\b.*\b(do|re|mi|fa|sol|la|si|ti)\b/i,
  /[♩♪♫♬𝄞𝄢♭♯♮]/,
];

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'song', 'sheet',
  'music', 'pdf', 'choir', 'choral', 'hymn', 'satb', 'copy', 'final', 'new',
  'version', 'score', 'arr', 'by', 'of', 'in', 'on', 'to', 'ya', 'wa', 'mu',
  'na', 'no', 'ni', 'ku', 'la', 'le', 'les', 'des', 'du', 'de',
]);

@Injectable()
export class PdfAnalyzerService {
  private readonly logger = new Logger(PdfAnalyzerService.name);

  constructor(
    @InjectRepository(Song)
    private readonly songRepository: Repository<Song>,
    private readonly ocrService: OcrService,
  ) {}

  async analyzePdf(file: Express.Multer.File): Promise<PdfAnalysisResult> {
    if (!file || !file.buffer) {
      throw new BadRequestException('Please upload a PDF file to analyze.');
    }

    const isPdf =
      file.mimetype === 'application/pdf' ||
      (file.originalname || '').toLowerCase().endsWith('.pdf');
    if (!isPdf) {
      throw new BadRequestException('Only PDF files (.pdf) are supported for analysis.');
    }

    const cleanFilename = this.fixFilenameEncoding(file.originalname || 'sheet.pdf');
    const filenameHints = this.parseFilename(cleanFilename);

    // 1. Extract PDF text, page count, and metadata safely
    let rawText = '';
    let pageCount = 0;
    let info: Record<string, any> = {};
    try {
      const parsed = await pdfParse(file.buffer, { max: 4 });
      rawText = (parsed.text || '').replace(/\s+/g, ' ').trim();
      pageCount = parsed.numpages || 0;
      info = parsed.info || {};
    } catch (err: any) {
      this.logger.warn(`pdf-parse warning for "${cleanFilename}": ${err?.message || err}`);
    }

    // 1b. OCR fallback when PDF has little or no selectable text (scanned/image sheets)
    let usedOcr = false;
    let ocrConfidence: number | null = null;
    let ocrPagesProcessed = 0;
    const embeddedTextLength = rawText.length;

    if (embeddedTextLength < 120) {
      this.logger.log(
        `Low selectable text (${embeddedTextLength} chars) in "${cleanFilename}" — running OCR`,
      );
      const ocrResult = await this.ocrService.extractTextFromPdf(file.buffer, 2);
      if (ocrResult && ocrResult.text.length > embeddedTextLength) {
        rawText = rawText
          ? `${rawText}\n\n${ocrResult.text}`
          : ocrResult.text;
        usedOcr = true;
        ocrConfidence = ocrResult.confidence;
        ocrPagesProcessed = ocrResult.pagesProcessed;
        this.logger.log(
          `OCR extracted ${ocrResult.text.length} chars from ${ocrResult.pagesProcessed} page(s) (conf=${ocrResult.confidence})`,
        );
      }
    }

    // 2. Inspect binary header/strings for embedded music notation fonts & creator software
    const rawLatin = file.buffer.subarray(0, Math.min(file.buffer.length, 600_000)).toString('latin1');
    const rawLower = rawLatin.toLowerCase();
    const creatorCombined = `${info?.Creator || ''} ${info?.Producer || ''} ${info?.Subject || ''}`.toLowerCase();

    const creatorTool =
      MUSIC_CREATOR_KEYWORDS.find((kw) => creatorCombined.includes(kw) || rawLower.includes(kw)) || null;
    const detectedMusicFonts = MUSIC_FONT_KEYWORDS.filter((font) => rawLower.includes(font));
    const matchedTextPatterns = MUSIC_TEXT_PATTERNS.filter((re) => re.test(rawText)).length;

    const isScanned = embeddedTextLength < 35 && !creatorTool && detectedMusicFonts.length === 0;
    const stillUnreadable = isScanned && rawText.length < 35;
    const strongHeuristicMusic =
      Boolean(creatorTool) ||
      detectedMusicFonts.length >= 1 ||
      matchedTextPatterns >= 2;

    // 3. Load existing songs & categories from DB
    const allSongs = await this.songRepository.find();
    const existingCategories = [
      ...new Set(
        allSongs
          .map((s) => (s.category || '').trim().toUpperCase())
          .filter(Boolean),
      ),
    ];

    // 4. Ask Groq to verify music notation & extract clean metadata
    const urlsInPdf = this.extractUrls(rawText);
    const groqAnalysis = await this.analyzeWithGroq({
      filename: cleanFilename,
      text: rawText.slice(0, 4000),
      pdfInfo: {
        title: info?.Title || '',
        author: info?.Author || '',
        subject: info?.Subject || '',
        creator: info?.Creator || '',
        producer: info?.Producer || '',
      },
      pageCount,
      creatorTool,
      detectedMusicFonts,
      isScanned: stillUnreadable,
      usedOcr,
      existingCategories,
    });

    // Combine heuristic & AI signals reliably
    let isMusicNotation: boolean | 'uncertain';
    let confidence: number;
    let notationReason: string;

    if (groqAnalysis) {
      if (stillUnreadable) {
        isMusicNotation = 'uncertain';
        confidence = 0.45;
        notationReason =
          'This PDF looks like a scanned image without clear readable text. Please double-check the details below.';
      } else {
        isMusicNotation = groqAnalysis.isMusicNotation || strongHeuristicMusic;
        confidence =
          strongHeuristicMusic && groqAnalysis.confidence < 0.85
            ? 0.9
            : groqAnalysis.confidence;
        notationReason = groqAnalysis.notationReason;
      }
    } else if (stillUnreadable) {
      isMusicNotation = 'uncertain';
      confidence = 0.45;
      notationReason =
        'This PDF appears to be a scanned document with unreadable text. You can still enter the song details below.';
    } else if (strongHeuristicMusic) {
      isMusicNotation = true;
      confidence = 0.82;
      notationReason = creatorTool
        ? `Music notation document detected (created with ${creatorTool}).`
        : detectedMusicFonts.length > 0
          ? `Music notation fonts detected (${detectedMusicFonts.slice(0, 2).join(', ')}).`
          : 'Musical terms and sheet structure detected in the document.';
    } else {
      isMusicNotation = matchedTextPatterns >= 1 ? 'uncertain' : false;
      confidence = matchedTextPatterns >= 1 ? 0.55 : 0.7;
      notationReason =
        matchedTextPatterns >= 1
          ? 'Some musical terms were found, but we could not fully confirm this is a music sheet.'
          : 'No clear music notation fonts, software metadata, or sheet music structure were found in this PDF.';
    }

    const extracted = {
      name: (groqAnalysis?.name || info?.Title || filenameHints.title || '').trim(),
      artist: (groqAnalysis?.artist || info?.Author || filenameHints.artist || '').trim(),
      album: (groqAnalysis?.album || '').trim() || 'Unknown',
      category: (groqAnalysis?.category || '').trim().toUpperCase(),
      description: (groqAnalysis?.description || '').trim(),
      releaseDate: this.normalizeDate(groqAnalysis?.releaseDate || ''),
      external_link: (groqAnalysis?.external_link || urlsInPdf[0] || '').trim(),
    };

    // 5. Fast hybrid duplicate check against ALL songs in DB
    const candidateDuplicates = this.findCandidateDuplicates(
      allSongs,
      extracted,
      cleanFilename,
      rawText,
    );

    // 6. Optional AI semantic verification for ambiguous candidates (not already exact matches)
    const needsAiCheck =
      candidateDuplicates.length > 0 &&
      candidateDuplicates[0].matchScore < 0.92;

    let duplicates = candidateDuplicates;
    if (needsAiCheck) {
      const verified = await this.verifyDuplicatesWithGroq(
        extracted,
        cleanFilename,
        candidateDuplicates,
      );
      if (verified) {
        duplicates = verified;
      }
    }

    return {
      isMusicNotation,
      confidence: Number(confidence.toFixed(2)),
      notationReason,
      isScanned,
      usedOcr,
      ocrConfidence,
      pageCount,
      extracted,
      duplicates,
      poweredBy: groqAnalysis ? 'groq' : 'heuristic',
      signals: {
        creatorTool,
        detectedMusicFonts: detectedMusicFonts.slice(0, 5),
        textLength: rawText.length,
        ocrPagesProcessed,
      },
    };
  }

  private fixFilenameEncoding(name: string): string {
    // Fix common UTF-8-as-latin1 mojibake from multer (e.g. "AbbÃ©" -> "Abbé")
    try {
      if (/Ã|Â/.test(name)) {
        return Buffer.from(name, 'latin1').toString('utf8');
      }
    } catch {
      // ignore
    }
    return name;
  }

  private parseFilename(filename: string): { title: string; artist: string } {
    const base = filename
      .replace(/\.pdf$/i, '')
      .replace(/\s*\(\d+\)\s*$/g, '')
      .replace(/[_]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    const parts = base.split(/\s+-\s+/);
    if (parts.length >= 2) {
      return {
        title: parts[0].trim(),
        artist: parts.slice(1).join(' - ').trim(),
      };
    }
    return { title: base, artist: '' };
  }

  private extractUrls(text: string): string[] {
    const matches = text.match(/https?:\/\/[^\s)>"']+/gi) || [];
    return [...new Set(matches.map((u) => u.replace(/[.,;]+$/, '')))].slice(0, 5);
  }

  private normalizeDate(value: string): string {
    const v = (value || '').trim();
    if (!v) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v;
    const yearMatch = v.match(/\b(19\d{2}|20\d{2})\b/);
    if (yearMatch) return `${yearMatch[1]}-01-01`;
    return '';
  }

  private normalizeText(value: string | null | undefined): string {
    return (value || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\.pdf$/i, '')
      .replace(/\(\d+\)/g, ' ')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private tokenize(value: string | null | undefined): Set<string> {
    const norm = this.normalizeText(value);
    const out = new Set<string>();
    for (const tok of norm.split(' ')) {
      if (tok.length >= 2 && !STOP_WORDS.has(tok)) out.add(tok);
    }
    return out;
  }

  private jaccard(a: Set<string>, b: Set<string>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const x of a) if (b.has(x)) inter++;
    return inter / (a.size + b.size - inter);
  }

  private diceBigram(a: string, b: string): number {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const map = new Map<string, number>();
    for (let i = 0; i < a.length - 1; i++) {
      const bg = a.slice(i, i + 2);
      map.set(bg, (map.get(bg) || 0) + 1);
    }
    let inter = 0;
    for (let i = 0; i < b.length - 1; i++) {
      const bg = b.slice(i, i + 2);
      const count = map.get(bg) || 0;
      if (count > 0) {
        map.set(bg, count - 1);
        inter++;
      }
    }
    return (2 * inter) / (a.length - 1 + (b.length - 1));
  }

  private findCandidateDuplicates(
    allSongs: Song[],
    extracted: {
      name: string;
      artist: string;
      description: string;
      external_link: string;
    },
    filename: string,
    rawText: string,
  ): DuplicateCandidate[] {
    const queryTitleNorm = this.normalizeText(extracted.name || filename);
    const queryArtistNorm = this.normalizeText(extracted.artist);
    const queryLinkNorm = (extracted.external_link || '').trim().toLowerCase().replace(/\/+$/, '');
    const queryTitleTokens = this.tokenize(`${extracted.name} ${filename}`);
    const queryDescTokens = this.tokenize(`${extracted.description} ${rawText.slice(0, 600)}`);

    const hits: DuplicateCandidate[] = [];

    for (const song of allSongs) {
      const songTitleNorm = this.normalizeText(song.name);
      const songArtistNorm = this.normalizeText(song.artist);
      const songLinkNorm = (song.external_link || '').trim().toLowerCase().replace(/\/+$/, '');
      const songTitleTokens = this.tokenize(song.name);
      const songDescTokens = this.tokenize(song.description);

      const exactTitle = Boolean(queryTitleNorm && songTitleNorm && queryTitleNorm === songTitleNorm);
      const exactLink = Boolean(queryLinkNorm && songLinkNorm && queryLinkNorm === songLinkNorm);

      const containsTitle =
        Boolean(
          queryTitleNorm &&
            songTitleNorm &&
            queryTitleNorm.length >= 4 &&
            songTitleNorm.length >= 4 &&
            (queryTitleNorm.includes(songTitleNorm) || songTitleNorm.includes(queryTitleNorm)),
        );

      const titleTokenSim = this.jaccard(queryTitleTokens, songTitleTokens);
      const titleBigramSim = this.diceBigram(queryTitleNorm, songTitleNorm);
      const artistSim =
        queryArtistNorm && songArtistNorm
          ? Math.max(
              this.diceBigram(queryArtistNorm, songArtistNorm),
              this.jaccard(this.tokenize(extracted.artist), this.tokenize(song.artist)),
            )
          : 0;
      const descSim = this.jaccard(queryDescTokens, songDescTokens);

      let score =
        0.55 * Math.max(titleTokenSim, titleBigramSim) +
        0.25 * artistSim +
        0.15 * descSim;

      if (exactLink) score = Math.max(score, 0.96);
      if (exactTitle && artistSim >= 0.5) score = Math.max(score, 0.98);
      else if (exactTitle) score = Math.max(score, 0.92);
      else if (containsTitle && artistSim >= 0.4) score = Math.max(score, 0.85);
      else if (containsTitle) score = Math.max(score, 0.68);

      // Keep same-title-ish or strong link/description matches
      if (score >= 0.35 || exactTitle || exactLink) {
        const matchType: DuplicateCandidate['matchType'] =
          score >= 0.88 ? 'exact' : score >= 0.62 ? 'high' : 'possible';

        let reason = 'Similar title or lyrics found in the library.';
        if (exactLink) reason = 'Matches an existing song link in the library.';
        else if (exactTitle && artistSim >= 0.5) reason = 'Same song title and artist already exist.';
        else if (exactTitle) reason = 'A song with this exact title already exists.';
        else if (containsTitle && artistSim >= 0.4) reason = 'Very similar title by the same artist.';
        else if (artistSim >= 0.6 && titleTokenSim >= 0.3) reason = 'Similar title and matching composer.';

        hits.push({
          id: song.id,
          name: song.name,
          artist: song.artist || null,
          category: song.category,
          pdf_sheet: song.pdf_sheet || null,
          external_link: song.external_link || null,
          matchScore: Number(Math.min(1, score).toFixed(2)),
          matchType,
          reason,
        });
      }
    }

    return hits
      .sort((a, b) => b.matchScore - a.matchScore)
      .slice(0, 5);
  }

  private async callGroqJson(
    systemPrompt: string,
    userPrompt: string,
    maxTokens = 450,
  ): Promise<any | null> {
    const apiKey = process.env.GROQ_API_KEY?.trim();
    if (!apiKey) return null;

    const primaryModel = process.env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
    const models = [...new Set([primaryModel, 'openai/gpt-oss-20b'])];

    for (const model of models) {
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
            temperature: 0.1,
            max_tokens: maxTokens,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          this.logger.warn(`Groq PDF (${model}) ${res.status}: ${text.slice(0, 180)}`);
          continue;
        }

        const data: any = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content === 'string' && content.trim()) {
          return JSON.parse(content);
        }
      } catch (err: any) {
        this.logger.warn(`Groq PDF (${model}) failed: ${err?.message || err}`);
      } finally {
        clearTimeout(timer);
      }
    }

    return null;
  }

  private async analyzeWithGroq(input: {
    filename: string;
    text: string;
    pdfInfo: Record<string, any>;
    pageCount: number;
    creatorTool: string | null;
    detectedMusicFonts: string[];
    isScanned: boolean;
    usedOcr?: boolean;
    existingCategories: string[];
  }): Promise<{
    isMusicNotation: boolean;
    confidence: number;
    notationReason: string;
    name: string;
    artist: string;
    album: string;
    category: string;
    description: string;
    releaseDate: string;
    external_link: string;
  } | null> {
    const systemPrompt =
      'You are a liturgical and choral sheet music analyst for InotaVault (Kinyarwanda, Latin, French, and English choir music). ' +
      'Inspect the provided PDF text, filename, metadata, and technical signals to: ' +
      '(1) judge if it is a music notation / sheet music file (not an invoice, CV, essay, or random document), ' +
      '(2) extract clean song metadata for autofilling an upload form. ' +
      'For category, prefer the best match from existingCategories when appropriate (uppercase liturgical part like KWINJIRA, TUBABARIRE, GLORIA, GUTURA, NYIRUBUTAGATIFU, GUHAZWA, GUSHIMIRA, GUSOZA, NOHELI, PASIKA, BIKIRAMARIYA, OTHER). ' +
      'For description, write a detailed, well-structured description of 3 to 4 sentences covering what is evident from the score: title and composer/arranger, language(s), liturgical role or season, vocal arrangement/instrumentation (e.g. SATB, unison, solo + choir), tempo/dynamic/structure cues (e.g. refrain, verses, Moderato, Allegro), page count, and a brief summary of the main lyrical theme or message. Do not invent facts not supported by the text/metadata. ' +
      'Never invent URLs or albums not present; use empty string if unknown. ' +
      'Respond ONLY with strict JSON: ' +
      '{"isMusicNotation":boolean,"confidence":0.0-1.0,"notationReason":"short user-friendly sentence","name":"","artist":"","album":"","category":"","description":"Detailed 3-4 sentence description of the song and sheet music","releaseDate":"YYYY-MM-DD or empty","external_link":""}';

    const parsed = await this.callGroqJson(systemPrompt, JSON.stringify(input), 700);
    if (!parsed || typeof parsed !== 'object') return null;

    return {
      isMusicNotation: Boolean(parsed.isMusicNotation),
      confidence:
        typeof parsed.confidence === 'number'
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0.7,
      notationReason:
        typeof parsed.notationReason === 'string' && parsed.notationReason.trim()
          ? parsed.notationReason.trim()
          : parsed.isMusicNotation
            ? 'Looks like a valid music notation sheet.'
            : 'Could not confirm this document is music notation.',
      name: typeof parsed.name === 'string' ? parsed.name : '',
      artist: typeof parsed.artist === 'string' ? parsed.artist : '',
      album: typeof parsed.album === 'string' ? parsed.album : '',
      category: typeof parsed.category === 'string' ? parsed.category : '',
      description: typeof parsed.description === 'string' ? parsed.description : '',
      releaseDate: typeof parsed.releaseDate === 'string' ? parsed.releaseDate : '',
      external_link: typeof parsed.external_link === 'string' ? parsed.external_link : '',
    };
  }

  private async verifyDuplicatesWithGroq(
    extracted: {
      name: string;
      artist: string;
      category: string;
      description: string;
      external_link: string;
    },
    filename: string,
    candidates: DuplicateCandidate[],
  ): Promise<DuplicateCandidate[] | null> {
    const byId = new Map(candidates.map((c) => [c.id, c]));
    const systemPrompt =
      'You check whether an uploaded choral song PDF matches existing songs in the InotaVault database. ' +
      'Compare titles (including spelling/accent/language variants), composers, links, and descriptions. ' +
      'Only flag true duplicates or strongly similar versions. Only use IDs from candidates. ' +
      'Respond ONLY with strict JSON: {"matches":[{"id":"...","matchType":"exact"|"high"|"possible","reason":"short user-friendly sentence"}]}';

    const userPrompt = JSON.stringify({
      uploadedSong: {
        filename,
        name: extracted.name,
        artist: extracted.artist,
        category: extracted.category,
        description: extracted.description,
        external_link: extracted.external_link,
      },
      candidates: candidates.map((c) => ({
        id: c.id,
        name: c.name,
        artist: c.artist,
        category: c.category,
        external_link: c.external_link,
        matchScore: c.matchScore,
      })),
    });

    const parsed = await this.callGroqJson(systemPrompt, userPrompt, 350);
    if (!parsed || !Array.isArray(parsed.matches)) return null;

    const out: DuplicateCandidate[] = [];
    for (const m of parsed.matches) {
      const id = typeof m?.id === 'string' ? m.id : '';
      const orig = byId.get(id);
      if (!orig) continue;
      const mt =
        m?.matchType === 'exact' || m?.matchType === 'high' || m?.matchType === 'possible'
          ? m.matchType
          : orig.matchType;
      out.push({
        ...orig,
        matchType: mt,
        reason: typeof m?.reason === 'string' && m.reason.trim() ? m.reason.trim() : orig.reason,
      });
    }

    return out;
  }
}
