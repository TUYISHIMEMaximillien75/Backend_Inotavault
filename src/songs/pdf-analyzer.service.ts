import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Song } from './entities/song.entity';
import { OcrService } from './ocr.service';
import { YouTubeSearchService } from './youtube-search.service';
import { GroqService } from '../groq/groq.service';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pdfParse = require('pdf-parse');

export interface DuplicateCandidate {
  id: string;
  slug: string | null;
  name: string;
  artist: string | null;
  category: string;
  pdf_sheet: string | null;
  external_link: string | null;
  matchScore: number;
  matchType: 'exact' | 'high' | 'possible';
  reason: string;
}

export interface CategoryProfile {
  category: string;
  count: number;
  meaning: string;
  samples: string[];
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
  categoryReason?: string;
  categoryConfidence?: number;
  descriptionSource?: 'ai' | 'youtube' | 'none';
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

const INTERNAL_CATEGORIES = new Set(['UPLOADED', 'ALL']);

/**
 * Known liturgical / choral category meanings across Kinyarwanda, Swahili, French, Latin, and English.
 * Unknown custom categories created by users are still included dynamically via DB song samples.
 */
const CATEGORY_MEANINGS: Record<string, string> = {
  KWINJIRA:
    'Entrance / Processional hymn at the beginning of Mass. Gathering, entering God’s house (e.g. "Dukumbuye iwawe", "Ingoro y’Imana", "Entrée", "Introit").',
  TUBABARIRE:
    'Penitential / Kyrie (mercy) song asking God for forgiveness (e.g. "Kyrie", "Utubabarire", "Seigneur prends pitié", "Bwana utuhurumie", "Lord have mercy").',
  GLORIA:
    'Gloria in excelsis Deo — hymn of glory and praise to God after the Kyrie (e.g. "Imana nisingizwe mu ijuru", "Gloire à Dieu", "Glory to God", "Utukufu").',
  'INDANGAKWEMERA-CREDO':
    'Profession of Faith / Creed (e.g. "Credo", "Nemera Imana imwe", "Impamyakwemera", "Je crois en Dieu", "Nasadiki").',
  GUTURA:
    'Offertory / Presentation of Gifts (bread, wine, self-offering). Key words: "Akira" (receive/accept), "Turagutura", "Tugutuye", "Byakire", "Offertoire", "Sadaka", "Take and receive".',
  NYIRUBUTAGATIFU:
    'Sanctus / Holy, Holy, Holy acclamation before the Eucharistic Prayer (e.g. "Sanctus", "Nyirubutagatifu", "Saint est le Seigneur", "Mtakatifu").',
  'NTAMA WIMANA':
    'Agnus Dei / Lamb of God sung during the breaking of bread (e.g. "Agnus Dei", "Ntama w’Imana", "Agneau de Dieu", "Mwanakondoo", "Lamb of God").',
  GUHAZWA:
    'Communion song during reception of the Eucharist (Body and Blood of Christ). Key words: "Guhazwa", "Tuguhabwe", "Ngwino uture muri twe", "Umugati w’ubugingo", "Communion", "Eucharist".',
  GUSHIMIRA:
    'Thanksgiving / Post-Communion praise after receiving Communion. Key words: "Gushimira", "Dushimire", "Urakoze", "Shimwa", "Nakushukuru", "Merci Seigneur", "Thanksgiving", "Praise".',
  GUSOZA:
    'Recessional / Dismissal / Sending forth song at the end of Mass (e.g. "Gusoza", "Gusohoka", "Sortie", "Go forth"). Also Marian closing hymns when explicitly meant for dismissal.',
  NOHELI:
    'Christmas season songs celebrating the birth of Jesus Christ (e.g. "Noheli", "Aravutse", "Yezu yatuvukiye", "Noël", "Christmas", "Emmanweli", "Betelehemu", "Uwatuvukiye").',
  PASIKA:
    'Easter season / Resurrection songs celebrating Christ rising from the dead (e.g. "Pasika", "Yazutse", "Nazutse", "Umuzuka", "Alleluia" for Easter, "Pâques", "Easter").',
  UBUKWE:
    'Wedding / Matrimony / Marriage songs about love between spouses and blessing a couple (e.g. "Ubukwe", "Icyo Imana yafatanyije", "Umufasha wawe", "Bwana Yesu alisema", "Mariage", "Wedding").',
  BIKIRAMARIYA:
    'Marian / Virgin Mary devotional hymns (e.g. "Ave Maria", "Mariya", "Bikira Mariya", "Mwamikazi", "Mubyeyi mwiza", "Mama Maria").',
  'ROHO MUTAGATIFU':
    'Holy Spirit / Pentecost hymns (e.g. "Roho Mutagatifu", "Ngwino Roho", "Esprit Saint", "Roho Mtakatifu", "Veni Creator").',
  ALLELUYA:
    'Gospel Acclamation / Alleluia (short joyful verse before the Gospel reading).',
  GUSHINGURA:
    'Funeral / Requiem / Memorial songs for the deceased and eternal rest (e.g. "Requiem", "Uruhuko rw’iteka", "Gushyingura", "Funeral").',
  OTHER:
    'Last-resort fallback ONLY when the song genuinely does not fit any other existing category.',
};

const CATEGORY_HEURISTIC_RULES: Array<{ category: string; pattern: RegExp; reason: string }> = [
  { category: 'TUBABARIRE', pattern: /\b(kyrie|tubabarire|utubabarire|mbabarira|prends piti[eé]|utuhurumie|lord have mercy|miserere)\b/i, reason: 'Matches penitential/Kyrie terminology.' },
  { category: 'GLORIA', pattern: /\b(gloria|imana nisingizwe|gloire [aà] dieu|glory to god|utukufu)\b/i, reason: 'Matches Gloria hymn terminology.' },
  { category: 'INDANGAKWEMERA-CREDO', pattern: /\b(credo|indangakwemera|impamyakwemera|nemera imana|je crois en dieu|nasadiki)\b/i, reason: 'Matches Creed / profession of faith terminology.' },
  { category: 'NYIRUBUTAGATIFU', pattern: /\b(sanctus|nyirubutagatifu|mtakatifu|holy holy|hosanna in excelsis)\b/i, reason: 'Matches Sanctus acclamation terminology.' },
  { category: 'NTAMA WIMANA', pattern: /\b(agnus dei|ntama w'?imana|agneau de dieu|mwanakondoo|lamb of god)\b/i, reason: 'Matches Agnus Dei / Lamb of God terminology.' },
  { category: 'NOHELI', pattern: /\b(noheli|no[eë]l|christmas|aravutse|yatuvukiye|uwatuvukiye|betelehemu|bethlehem|natal|imana yigize umuntu)\b/i, reason: 'Matches Christmas / Nativity theme.' },
  { category: 'PASIKA', pattern: /\b(pasika|p[aâ]ques|easter|yazutse|nazutse|umuzuka|umuzukambere|resurrect|fufuka)\b/i, reason: 'Matches Easter / Resurrection theme.' },
  { category: 'UBUKWE', pattern: /\b(ubukwe|wedding|mariage|marriage|icyo imana yafatanyije|bwana yesu alisema|umufasha wawe|abageni|gushyingirwa)\b/i, reason: 'Matches wedding / matrimony theme.' },
  { category: 'GUTURA', pattern: /\b(gutura|turagutura|tugutuye|ngutura|akira|byakire|wakire|offertory|offertoire|sadaka|ituro|amaturo|offrande)\b/i, reason: 'Matches offertory / presentation of gifts theme.' },
  { category: 'GUHAZWA', pattern: /\b(guhazwa|tuguhabwe|tumuhabwe|ngwino uture|communion|eucharist|umugati w'?ubugingo|umubiri wa kristu|mwili na damu)\b/i, reason: 'Matches Communion / Eucharist theme.' },
  { category: 'GUSHIMIRA', pattern: /\b(gushimira|dushimire|ndashimira|urakoze|shimwa|nisingizwe|nakushukuru|shukrani|thanksgiving|merci seigneur|hahirwa umuryango)\b/i, reason: 'Matches thanksgiving / praise theme.' },
  { category: 'KWINJIRA', pattern: /\b(kwinjira|entrance|processional|introit|entr[eé]e|dukumbuye iwawe|ingoro y'?imana|mu nzu y'?imana)\b/i, reason: 'Matches entrance / processional theme.' },
  { category: 'GUSOZA', pattern: /\b(gusoza|gusohoka|recessional|dismissal|sortie)\b/i, reason: 'Matches dismissal / recessional theme.' },
  { category: 'BIKIRAMARIYA', pattern: /\b(ave maria|bikira mariya|mubyeyi mwiza|mwamikazi|virgin mary|salve regina|magnificat|mama maria)\b/i, reason: 'Matches Marian devotional theme.' },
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
    private readonly youtubeSearchService: YouTubeSearchService,
    private readonly groqService: GroqService,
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

    // 3. Load existing songs & build semantic category catalog from DB
    const allSongs = await this.songRepository.find();
    const categoryCatalog = this.buildCategoryProfiles(allSongs);
    const existingCategories = categoryCatalog.map((c) => c.category);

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
      categoryCatalog,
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
      category: this.resolveExistingCategory(groqAnalysis?.category || '', existingCategories),
      description: (groqAnalysis?.description || '').trim(),
      releaseDate: this.normalizeDate(groqAnalysis?.releaseDate || ''),
      external_link: (groqAnalysis?.external_link || urlsInPdf[0] || '').trim(),
    };

    // 4a. If AI could not describe the song, fall back to YouTube description, else "No description"
    let descriptionSource: 'ai' | 'youtube' | 'none' = 'ai';
    if (isMusicNotation !== false && this.isMissingDescription(extracted.description)) {
      const ytQuery = [extracted.name, extracted.artist].filter(Boolean).join(' ').trim();
      const ytDescription = ytQuery
        ? await this.youtubeSearchService.findBestDescription(
            ytQuery,
            extracted.artist || undefined,
          )
        : '';

      if (ytDescription) {
        extracted.description = ytDescription;
        descriptionSource = 'youtube';
      } else {
        extracted.description = 'No description';
        descriptionSource = 'none';
      }
    }

    // 4b. Dedicated semantic category classification using existing DB categories + their meanings
    let categoryReason = '';
    let categoryConfidence: number | undefined;
    if (isMusicNotation !== false && categoryCatalog.length > 0) {
      const aiCat = await this.classifyCategoryWithGroq({
        name: extracted.name,
        artist: extracted.artist,
        description: extracted.description,
        lyricsExcerpt: rawText.slice(0, 2200),
        filename: cleanFilename,
        initialCategory: extracted.category,
        categoryCatalog,
      });

      if (aiCat) {
        extracted.category = aiCat.category;
        categoryReason = aiCat.reason;
        categoryConfidence = aiCat.confidence;
      } else {
        const heuristicCat = this.classifyCategoryHeuristic(
          `${extracted.name} ${extracted.description} ${rawText.slice(0, 1200)} ${cleanFilename}`,
          existingCategories,
        );
        if (heuristicCat) {
          extracted.category = heuristicCat.category;
          categoryReason = heuristicCat.reason;
          categoryConfidence = heuristicCat.confidence;
        }
      }
    }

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
      categoryReason: categoryReason || undefined,
      categoryConfidence,
      descriptionSource,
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

  private isMissingDescription(value: string | null | undefined): boolean {
    const cleaned = (value || '').trim();
    if (!cleaned) return true;
    return /^(no\s+description|none|n\/a|unknown|-)$/i.test(cleaned);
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
          slug: song.slug || null,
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
    temperature = 0.1,
  ): Promise<any | null> {
    const res = await this.groqService.chatJson({
      label: 'Groq PDF',
      temperature,
      maxTokens,
      timeoutMs: GROQ_TIMEOUT_MS,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    });
    return res ? res.data : null;
  }

  private buildCategoryProfiles(allSongs: Song[]): CategoryProfile[] {
    const map = new Map<string, { count: number; samples: string[] }>();

    for (const song of allSongs) {
      const cat = (song.category || '').trim().toUpperCase();
      if (!cat || INTERNAL_CATEGORIES.has(cat)) continue;

      let entry = map.get(cat);
      if (!entry) {
        entry = { count: 0, samples: [] };
        map.set(cat, entry);
      }
      entry.count++;
      const cleanTitle = (song.name || '').trim();
      if (
        cleanTitle &&
        entry.samples.length < 4 &&
        !entry.samples.some((s) => s.toLowerCase() === cleanTitle.toLowerCase())
      ) {
        entry.samples.push(cleanTitle);
      }
    }

    return [...map.entries()]
      .sort((a, b) => {
        if (a[0] === 'OTHER') return 1;
        if (b[0] === 'OTHER') return -1;
        return b[1].count - a[1].count;
      })
      .map(([category, data]) => ({
        category,
        count: data.count,
        meaning:
          CATEGORY_MEANINGS[category] ||
          `Custom archive category "${category}" — infer its meaning from the category name and its example songs.`,
        samples: data.samples,
      }));
  }

  private resolveExistingCategory(
    rawCategory: string,
    existingCategories: string[],
  ): string {
    const cleaned = (rawCategory || '').trim().toUpperCase();
    if (!cleaned) return '';
    if (existingCategories.includes(cleaned)) return cleaned;

    const normCleaned = this.normalizeText(cleaned);
    for (const existing of existingCategories) {
      const normExisting = this.normalizeText(existing);
      if (normExisting === normCleaned) return existing;
    }

    // Common shorthand aliases mapped to exact DB category names
    const aliasGroups: string[][] = [
      ['INDANGAKWEMERA-CREDO', 'CREDO', 'INDANGAKWEMERA', 'IMPAMYAKWEMERA'],
      ['NTAMA WIMANA', "NTAMA W'IMANA", 'AGNUS DEI', 'LAMB OF GOD'],
      ['TUBABARIRE', 'KYRIE', 'UTUBABARIRE'],
      ['NYIRUBUTAGATIFU', 'SANCTUS'],
      ['NOHELI', 'NOEL', 'CHRISTMAS'],
      ['PASIKA', 'PAQUES', 'EASTER'],
      ['GUTURA', 'OFFERTORY', 'OFFERTOIRE', 'SADAKA'],
      ['GUHAZWA', 'COMMUNION'],
      ['GUSHIMIRA', 'THANKSGIVING'],
      ['KWINJIRA', 'ENTRANCE', 'ENTREE'],
      ['GUSOZA', 'GUSOHOKA', 'RECESSIONAL', 'DISMISSAL'],
      ['UBUKWE', 'WEDDING', 'MARIAGE'],
      ['GLORIA', 'IMANA NISINGIZWE'],
    ];

    for (const group of aliasGroups) {
      const normGroup = group.map((g) => this.normalizeText(g));
      if (normGroup.includes(normCleaned)) {
        const match = existingCategories.find((c) =>
          normGroup.includes(this.normalizeText(c)),
        );
        if (match) return match;
      }
    }

    return cleaned;
  }

  private classifyCategoryHeuristic(
    combinedText: string,
    existingCategories: string[],
  ): { category: string; confidence: number; reason: string } | null {
    for (const rule of CATEGORY_HEURISTIC_RULES) {
      const resolved = this.resolveExistingCategory(rule.category, existingCategories);
      if (resolved && existingCategories.includes(resolved) && rule.pattern.test(combinedText)) {
        return {
          category: resolved,
          confidence: 0.72,
          reason: rule.reason,
        };
      }
    }
    return existingCategories.includes('OTHER')
      ? { category: 'OTHER', confidence: 0.35, reason: 'No specific category matched automatically.' }
      : null;
  }

  private async classifyCategoryWithGroq(input: {
    name: string;
    artist: string;
    description: string;
    lyricsExcerpt: string;
    filename: string;
    initialCategory: string;
    categoryCatalog: CategoryProfile[];
  }): Promise<{ category: string; confidence: number; reason: string } | null> {
    const existingNames = input.categoryCatalog.map((c) => c.category);
    const systemPrompt =
      'You are an expert Catholic liturgical and choral music archivist for InotaVault (songs in Kinyarwanda, Swahili, Latin, French, and English). ' +
      'Your task is to choose the SINGLE BEST category for a song from the provided existing categoryCatalog. ' +
      'First carefully read EVERY category name, its meaning, and its example songs so you understand what each category represents (note: a few existing songs in the catalog may occasionally be misfiled, so prioritize the liturgical meaning of the category itself). ' +
      'Then carefully analyze the song name, subtitle/liturgical cue, description, message, and lyrics excerpt. ' +
      'Watch closely for multilingual liturgical cues: ' +
      'e.g. "Akira / Turagutura / Offertoire / Sadaka" = GUTURA; ' +
      '"Guhazwa / Ngwino uture / Umugati w’ubugingo / Communion" = GUHAZWA; ' +
      '"Gushimira / Dushimire / Nakushukuru / Urakoze / Thanksgiving" = GUSHIMIRA; ' +
      '"Kyrie / Utubabarire / Utuhurumie" = TUBABARIRE; ' +
      '"Gloria / Imana nisingizwe" = GLORIA; ' +
      '"Credo / Nemera Imana imwe / Impamyakwemera" = INDANGAKWEMERA-CREDO; ' +
      '"Sanctus / Nyirubutagatifu / Mtakatifu" = NYIRUBUTAGATIFU; ' +
      '"Agnus Dei / Ntama w’Imana / Mwanakondoo" = NTAMA WIMANA; ' +
      '"Aravutse / Noheli / Christmas / Noël" = NOHELI; ' +
      '"Yazutse / Nazutse / Pasika / Easter" = PASIKA; ' +
      '"Ubukwe / Icyo Imana yafatanyije / Bwana Yesu alisema / Wedding" = UBUKWE; ' +
      '"Dukumbuye iwawe / Ingoro y’Imana / Kwinjira / Entrance" = KWINJIRA; ' +
      '"Gusoza / Gusohoka / Dismissal / Recessional" = GUSOZA. ' +
      'Do NOT lazily pick OTHER — only choose OTHER if none of the specific categories fit the song’s title, message, or liturgical role. ' +
      'Never pick internal categories like UPLOADED. ' +
      'You MUST return an exact category string from existingCategories in categoryCatalog. ' +
      'Respond ONLY with strict JSON: {"category":"EXACT_CATEGORY_NAME","confidence":0.0-1.0,"reason":"concise 1-sentence reason referencing the song title/message and category meaning"}';

    const userPrompt = JSON.stringify({
      song: {
        name: input.name,
        artist: input.artist,
        filename: input.filename,
        description: input.description,
        lyricsOrTextExcerpt: input.lyricsExcerpt,
        initialSuggestion: input.initialCategory,
      },
      categoryCatalog: input.categoryCatalog,
    });

    const parsed = await this.callGroqJson(systemPrompt, userPrompt, 260, 0.0);
    if (!parsed || typeof parsed !== 'object') return null;

    const rawCat = typeof parsed.category === 'string' ? parsed.category : '';
    const resolved = this.resolveExistingCategory(rawCat, existingNames);
    if (!resolved || INTERNAL_CATEGORIES.has(resolved)) return null;

    return {
      category: existingNames.includes(resolved) ? resolved : rawCat.trim().toUpperCase(),
      confidence:
        typeof parsed.confidence === 'number'
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0.75,
      reason:
        typeof parsed.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : `Matched to ${resolved} based on song title and message.`,
    };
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
    categoryCatalog: CategoryProfile[];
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
      'For category, pick the SINGLE BEST exact match from categoryCatalog based on the song title, subtitle, lyrics, message, and each category’s meaning (avoid OTHER unless no specific category fits; never use UPLOADED). ' +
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
