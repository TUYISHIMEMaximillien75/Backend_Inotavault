import { Controller, Get, Post, Body, Patch, Param, Delete, UploadedFiles, UseInterceptors, Query, UploadedFile } from '@nestjs/common';
import { SongsService } from './songs.service';
import { PdfAnalyzerService } from './pdf-analyzer.service';
import { YouTubeSearchService } from './youtube-search.service';
import { CreateSongDto } from './dto/create-song.dto';
import { UpdateSongDto } from './dto/update-song.dto';

import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiBody, ApiConsumes, ApiSecurity } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { UseGuards } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';

import { User } from '../users/entities/user.entity';

@Controller('songs')
export class SongsController {
  constructor(
    private readonly songsService: SongsService,
    private readonly pdfAnalyzerService: PdfAnalyzerService,
    private readonly youtubeSearchService: YouTubeSearchService,
  ) { }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('youtube-search')
  async searchYouTube(
    @Query('query') query: string,
    @Query('limit') limit?: string,
    @Query('artist') artist?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 5;
    const results = await this.youtubeSearchService.search(
      query || '',
      Number.isFinite(parsedLimit) ? parsedLimit : 5,
      artist,
    );
    return {
      query: (query || '').trim(),
      results,
    };
  }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('youtube-description')
  async getYouTubeDescription(
    @Query('videoId') videoId?: string,
    @Query('url') url?: string,
  ) {
    const target = videoId || url || '';
    const resolvedId = this.youtubeSearchService.extractVideoId(target) || '';
    const description = target
      ? await this.youtubeSearchService.getVideoDescription(target)
      : '';
    return {
      videoId: resolvedId,
      description,
    };
  }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('analyze-pdf')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['pdf_sheet'],
      properties: {
        pdf_sheet: {
          type: 'string',
          format: 'binary',
        },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('pdf_sheet', {
      storage: memoryStorage(),
      limits: { fileSize: 15 * 1024 * 1024 },
    }),
  )
  analyzePdf(@UploadedFile() pdfFile: Express.Multer.File) {
    return this.pdfAnalyzerService.analyzePdf(pdfFile);
  }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('upload')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name', 'artist', 'category', 'description', 'releaseDate'],
      properties: {

        name: { type: 'string' },
        album: { type: 'string' },
        artist: { type: 'string' },

        category: { type: 'string' },
        description: { type: 'string' },

        releaseDate: { type: 'string', format: 'date' },
        
        pdf_sheet: {
          type: 'file',
          format: 'binary',
        },
        audio_file: {
          type: 'file',
          format: 'binary',
        },
        video_file: {
          type: 'file',
          format: 'binary',
        },
        coverImage: {
          type: 'file',
          format: 'binary',
        },
        external_link: { type: 'string' },
      },
    },
  })
  @UseInterceptors(
    FileFieldsInterceptor(
      [
        { name: 'pdf_sheet', maxCount: 1 },
        { name: 'video_file', maxCount: 1 },
        { name: 'audio_file', maxCount: 1 },
        { name: 'coverImage', maxCount: 1 },
      ],
      {
        storage: memoryStorage()
      },
    ),
  )

  uploadSong(@CurrentUser() user: User, @Body() createSongDto: CreateSongDto, @UploadedFiles() files: {
    pdf_sheet: Express.Multer.File[];
    audio_file?: Express.Multer.File[];
    video_file?: Express.Multer.File[];
    coverImage?: Express.Multer.File[];
  } ) {
    return this.songsService.createSong(user, createSongDto, files);
  }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Post('upload-for-repertoire')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['name', 'pdf_sheet'],
      properties: {
        name: { type: 'string', description: 'Song name / title' },
        pdf_sheet: { type: 'string', format: 'binary' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('pdf_sheet', { storage: memoryStorage() }),
  )
  uploadForRepertoire(
    @CurrentUser() user: User,
    @Body('name') name: string,
    @UploadedFile() pdfFile: Express.Multer.File,
  ) {
    return this.songsService.createSongForRepertoire(user, name, pdfFile);
  }

  @Public()
  @Get('/allsong')
  // gettiing page number and limit for pagination 
  async findAll(@Query('category') category: string, @Query('page') page: string, @Query('limit') limit: string) {
    const songs = await this.songsService.findAll(category);
    
    const newPage = parseInt(page);
    const newLimit = parseInt(limit);

    const startIndex= (newPage - 1) * newLimit;
    const endIndex = startIndex + newLimit;

    const paginatedSong = songs.slice(startIndex, endIndex);
    const total = songs.length;

    

    return {paginatedSong, total};
  }

  @Public()
  @Get('song/:id')
  findOne(@Param('id') id: string) {
    return this.songsService.findOne(id);
  }
  @Public()
  @Get('categories')
  findAllCategories() {
    return this.songsService.findAllCategories();
  }

  // get songs by uploader id by query
  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('uploader')
  getSongsByUploaderId(@Query('uploader_id') uploader_id: string) {
    return this.songsService.getSongsByUploaderId(uploader_id);
  }

  //search song
  @Public()
  @Get('search')
  searchSong(@Query('query') query: string) {
    return this.songsService.searchSong(query);
  }

  @Public()
  @Get('searchincategory')
  async searchIncategory(@Query('query') query: string, @Query('category') category: string) {
    const results = await this.songsService.searchIncategory(query, category);
    return results;
  }
  
  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard)
  @Get('searchinmylibrary')
  searchSongInMyLibrary(@CurrentUser() user: User, @Query('query') query: string) {
    return this.songsService.searchSongInMyLibrary(user, query);
  }


  @Post('like/:id')
  likeSong(@Param('id') id: string, @CurrentUser() user?: User) {
    return this.songsService.likeSong(id, user);
  }

  @Post('share/:id')
  shareSong(@Param('id') id: string, @CurrentUser() user?: User) {
    return this.songsService.shareSong(id, user);
  }

  @Patch('song/:id')
  update(@Param('id') id: string, @Body() updateSongDto: UpdateSongDto) {
    return this.songsService.update(id, updateSongDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.songsService.remove(id);
  }
}
