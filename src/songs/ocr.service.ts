import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { pdfToPng, VerbosityLevel } from 'pdf-to-png-converter';
import { createWorker, type Worker } from 'tesseract.js';
import * as path from 'path';
import * as fs from 'fs';

export interface OcrExtractionResult {
  text: string;
  confidence: number;
  pagesProcessed: number;
}

@Injectable()
export class OcrService implements OnModuleDestroy {
  private readonly logger = new Logger(OcrService.name);
  private worker: Worker | null = null;
  private workerInitPromise: Promise<Worker | null> | null = null;
  private isBusy = false;
  private readonly cacheDir = path.join(process.cwd(), '.ocr-cache');

  async onModuleDestroy() {
    if (this.worker) {
      try {
        await this.worker.terminate();
      } catch {
        // ignore shutdown errors
      }
      this.worker = null;
    }
  }

  private async getWorker(): Promise<Worker | null> {
    if (this.worker) return this.worker;
    if (this.workerInitPromise) return this.workerInitPromise;

    this.workerInitPromise = (async () => {
      try {
        if (!fs.existsSync(this.cacheDir)) {
          fs.mkdirSync(this.cacheDir, { recursive: true });
        }
        // Use English + French models (covers Kinyarwanda, Latin, French & English diacritics)
        const worker = await createWorker(['eng', 'fra'], 1, {
          cachePath: this.cacheDir,
          logger: () => {
            // Keep logs clean
          },
        });
        this.worker = worker;
        this.logger.log('Tesseract OCR worker initialized (eng+fra)');
        return worker;
      } catch (err: any) {
        this.logger.warn(
          `OCR init with eng+fra failed (${err?.message || err}); retrying with eng only`,
        );
        try {
          const worker = await createWorker('eng', 1, {
            cachePath: this.cacheDir,
            logger: () => {},
          });
          this.worker = worker;
          this.logger.log('Tesseract OCR worker initialized (eng)');
          return worker;
        } catch (err2: any) {
          this.logger.error(`Failed to initialize OCR worker: ${err2?.message || err2}`);
          return null;
        }
      } finally {
        this.workerInitPromise = null;
      }
    })();

    return this.workerInitPromise;
  }

  async extractTextFromPdf(
    pdfBuffer: Buffer,
    maxPages = 2,
  ): Promise<OcrExtractionResult | null> {
    // Wait briefly if another OCR job is currently using the shared worker
    let waitAttempts = 0;
    while (this.isBusy && waitAttempts < 30) {
      await new Promise((r) => setTimeout(r, 250));
      waitAttempts++;
    }
    if (this.isBusy) {
      this.logger.warn('OCR worker busy — skipping OCR for this request');
      return null;
    }

    this.isBusy = true;
    try {
      const pagesToProcess = Array.from({ length: maxPages }, (_, i) => i + 1);
      // pdfToPng expects an ArrayBuffer or Uint8Array slice / Buffer
      const pngPages = await pdfToPng(pdfBuffer, {
        pagesToProcess,
        viewportScale: 2.0,
        returnPageContent: true,
        verbosityLevel: VerbosityLevel.ERRORS,
      });

      const validPages = pngPages.filter((p) => p.content && p.content.length > 0);
      if (validPages.length === 0) {
        return null;
      }

      const worker = await this.getWorker();
      if (!worker) return null;

      const textChunks: string[] = [];
      const confidences: number[] = [];

      for (const page of validPages) {
        try {
          const { data } = await worker.recognize(page.content as Buffer);
          const cleaned = (data?.text || '')
            .replace(/[^\S\r\n]+/g, ' ')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
          if (cleaned) {
            textChunks.push(cleaned);
            if (typeof data?.confidence === 'number') {
              confidences.push(data.confidence);
            }
          }
        } catch (pageErr: any) {
          this.logger.warn(
            `OCR failed on page ${page.pageNumber}: ${pageErr?.message || pageErr}`,
          );
        }
      }

      if (textChunks.length === 0) {
        return null;
      }

      const avgConfidence =
        confidences.length > 0
          ? confidences.reduce((sum, c) => sum + c, 0) / confidences.length / 100
          : 0.5;

      return {
        text: textChunks.join('\n\n').slice(0, 4500),
        confidence: Number(Math.max(0, Math.min(1, avgConfidence)).toFixed(2)),
        pagesProcessed: validPages.length,
      };
    } catch (err: any) {
      this.logger.warn(`PDF OCR extraction failed: ${err?.message || err}`);
      return null;
    } finally {
      this.isBusy = false;
    }
  }
}
