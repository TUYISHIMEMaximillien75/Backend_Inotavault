export interface DefaultKnowledgeSeed {
  title: string;
  category: string;
  content: string;
}

export const DEFAULT_SARAH_KNOWLEDGE: DefaultKnowledgeSeed[] = [
  {
    title: 'About InotaVault Platform',
    category: 'Overview',
    content:
      'InotaVault is a digital archive and collaboration platform for sacred, liturgical, and choral music — especially Kinyarwanda, Swahili, Latin, French, and English choir music. Musicians, choirs, conductors, and visitors can browse music sheets (PDF), listen to audio files, watch videos or YouTube performances, discover personalized song recommendations, upload and edit songs with AI-assisted PDF analysis, build and share liturgical repertoires (including a built-in Holy Mass template), and engage through likes, comments, and notifications. Created by MATY Codes in collaboration with choral communities including Chorales Le Bon Berger and St Paul Kicukiro.',
  },
  {
    title: 'User Roles and Permissions',
    category: 'Roles & Access',
    content:
      'InotaVault defines three roles: USER (default on registration), CREATOR (role enum value displayed as a badge in the Admin Panel, currently sharing the same permissions as USER), and ADMIN. ' +
      'Guests (not logged in) can view the Home page, browse /songs (For You trending feed and Latest feed), search songs, filter by category, open /songs/:id to view Video/YouTube, PDF Sheet, and Audio, download PDF sheets, copy share links, see similar songs, view comments and like counts, and view shared public repertoires (/repertoire/:id). Guests are prompted to log in before liking a song or posting a comment. ' +
      'Logged-in users can do everything guests can do, plus receive personalized For You recommendations, like songs, comment on songs, access /dashboard, upload songs with AI autofill and YouTube matching, edit/delete their songs, build/edit/share repertoires, quick-upload PDFs into repertoires, view/mark notifications, and update their profile/password. ' +
      'Admins (role = ADMIN) additionally access /dashboard/admin to view all users, toggle roles between USER and ADMIN, inspect any user’s uploaded songs, delete any song, edit the Home page Hero Slideshow and Featured Artists, view platform-wide statistics, and manage Sarah AI (knowledge base, chat logs, and low-confidence questions).',
  },
  {
    title: 'Landing Page (Home)',
    category: 'Navigation',
    content:
      'The Landing Page (/) displays a full-screen auto-advancing Hero Slideshow, a "What We Offer" feature summary (Music Library, Media Support, Smart Repertoires, Secure & Structured), a horizontal Featured Artists carousel (photo, choir name, highlighted songs, and direct YouTube channel link), a live Stats Strip pulled from the database (users, music sheets, featured artists/categories), and CTA buttons to Browse Library (/songs) or Start Uploading (/upload). Admins can customize the slideshow images and featured artists from Admin Dashboard -> Home Content.',
  },
  {
    title: 'Music Library (/songs) — For You, Latest, Search & Filter',
    category: 'Library',
    content:
      'The public Music Library (/songs) supports two feed modes: "For You" (personalized AI/hybrid recommendations for signed-in users based on their views, likes, comments, uploads, and repertoires — or trending/community picks for guests — with a Refresh button) and "Latest" (chronological newest-first order). ' +
      'Users can paginate through songs (6 per page), filter by category from the sticky NavBar dropdown (saved in browser localStorage), and open the global Search Modal to search across song name, artist, album, and category in real time (debounced). Each song card displays media badges (PDF sheet, audio, video/YouTube), views, likes, and comment count.',
  },
  {
    title: 'Song Viewer (/songs/:id) — Media, Download, Comments & Similar Songs',
    category: 'Songs',
    content:
      'Opening a song (/songs/:id) loads a multi-tab media player that automatically selects the best available format: Video (uploaded video file or embedded YouTube player), Sheet (embedded PDF viewer), or Audio (player with vinyl animation). ' +
      'Anyone can download the PDF sheet via the "Sheet" button, view the description and composer/artist, see view counts (incremented automatically on view), read comments, copy the page link with Share, and browse up to 5 Similar/Recommended songs in the sidebar. ' +
      'Logged-in users can also Like the song and post Comments (guests who click "Login to Comment" are redirected back to the same song after logging in). Opening a song logs a view interaction used to improve recommendations.',
  },
  {
    title: 'Uploading a Song & AI Autofill (/dashboard/upload)',
    category: 'Upload & AI',
    content:
      'Uploading a song uses a 2-step document-first workflow on /dashboard/upload (also accessible via /upload): ' +
      'Step 1 — Upload PDF Music Sheet (required, PDF format only, up to 15 MB). You can drag-and-drop or click to choose a file, and preview/hide/replace/remove it inline. InotaVault automatically analyzes the PDF: (a) checks if it is genuine music notation using notation software metadata (MuseScore, Finale, Sibelius, Dorico, LilyPond, etc.), embedded music fonts, musical terms, and Groq AI; (b) runs OCR via Tesseract.js (English + French models) if the PDF is scanned or has little selectable text; (c) checks for duplicate or very similar songs already in the archive and warns you with a link to view them; (d) auto-fills Song Name, Artist/Composer, Album, Category, Release Date, Description, and any URL found in the PDF. ' +
      'Step 2 — Review & Edit Details. All autofilled fields are editable. Required fields are Song Name, Artist/Composer, Category (choose existing or select "+ Add new category"), Album, and Description. You can also attach optional Audio, Video, and Cover Image files (stored securely on Cloudinary). ' +
      'When upload completes, a floating centered success popup appears with a 3-second countdown bar, a "View Song" button to open the published song immediately, and an "Upload Another" button to stay on /dashboard/upload and upload the next song automatically when the countdown finishes.',
  },
  {
    title: 'YouTube Matches Picker & Description Fallback',
    category: 'Upload & AI',
    content:
      'Right after AI autofill finishes on the Upload Song page, InotaVault automatically searches YouTube using the extracted Song Name and Artist/Composer and shows the top 3–5 matching videos inside the "YouTube Matches" panel below the YouTube / External Link field. ' +
      'Each match displays its thumbnail, duration badge, title, channel, views, and publish date. Users can click "Play" to preview the video inside an inline embedded player, click "Replay" to restart it from 0:00, edit the search query and click "Search" again to refine results, open it on YouTube, or click "Choose" / "Use This Link" to automatically fill the YouTube / External Link field. ' +
      'For the song Description: if AI cannot generate a description from the PDF, InotaVault automatically tries to fetch one from the best matching YouTube video (and also fetches it when you click "Choose" on a video while the description is blank or "No description"). If no description is found on YouTube either, it defaults to "No description".',
  },
  {
    title: 'Liturgical & Song Categories (AI Classification)',
    category: 'Categories',
    content:
      'During PDF upload, InotaVault’s AI analyzes all existing categories in the database along with their liturgical meanings and sample songs, then categorizes the song based on its title, lyrics, message, and description (and displays a short 1-sentence explanation right below the Category dropdown). ' +
      'Common InotaVault categories include: KWINJIRA (Entrance/Processional), TUBABARIRE (Kyrie/Penitential), GLORIA (Glory to God), INDANGAKWEMERA-CREDO (Creed/Profession of Faith), GUTURA (Offertory/Gifts — e.g. Akira, Turagutura, Offertoire, Sadaka), NYIRUBUTAGATIFU (Sanctus/Holy), NTAMA WIMANA (Agnus Dei/Lamb of God), GUHAZWA (Communion/Eucharist), GUSHIMIRA (Thanksgiving/Praise — e.g. Nakushukuru, Urakoze), GUSOZA (Dismissal/Recessional), NOHELI (Christmas/Nativity), PASIKA (Easter/Resurrection), UBUKWE (Wedding/Matrimony), BIKIRAMARIYA (Marian hymns), and OTHER (last-resort fallback). Users can also choose "+ Add new category" to create custom categories, and internal "UPLOADED" tags from quick repertoire uploads are excluded from AI suggestions.',
  },
  {
    title: 'Personal Dashboard (/dashboard) & My Songs (/dashboard/songs)',
    category: 'Dashboard',
    content:
      'The Dashboard Home (/dashboard) gives logged-in users a greeting, quick actions (Upload, New Repertoire), 4 summary cards (Songs, Repertoires, Categories, PDF Sheets), a media breakdown (Audio, Video, Sheets), an Audience Engagement panel showing total Likes, Views, and Comments across their uploads plus their Top Performing Songs, recent songs, recent repertoires, and a personalized AI Recommendations section with a Refresh button. ' +
      'My Songs (/dashboard/songs) lists only the songs uploaded by the logged-in user (sorted newest first, 8 per page), with media icons, debounced search inside your own library, Edit (/dashboard/edit_song/:id) to update metadata/category/links/description, and Delete with confirmation.',
  },
  {
    title: 'Repertoires Builder & Public Sharing (/dashboard/repertoires)',
    category: 'Repertoires',
    content:
      'Repertoires let users organize ordered song lists for liturgical events or performances. On /dashboard/repertoires, users can view all their saved repertoires, share any repertoire via WhatsApp, Facebook, X (Twitter), or Copy Link (/repertoire/:id), edit an existing repertoire (/dashboard/edit_repertoire/:id), or create a new one (/dashboard/create_repertoires). ' +
      'In the builder, users enter a title and choose an Event Type (Holy Mass, Wedding, Concert, Funeral, or add a custom event type). Selecting "Holy Mass" automatically loads the 13 standard liturgical sections: KWINJIRA, TUBABARIRE, GLORIYA, ZABURI, ALLELUYA, INDANGAKWEMERA, IGISABISHO/AMASENGESHO RUSANGE, GUTURA, NYIRUBUTAGATIFU, NTAMA W’IMANA, GUHAZWA, GUSHIMIRA, and GUSOZA. ' +
      'Sections can be added, renamed, removed, and moved up or down. Inside each section, Smart Song Input supports 3 ways to add songs: (1) search and attach an existing InotaVault library song, (2) quick-upload a PDF straight into the section (saves to your library under upload_source="repertoire"), or (3) type a song title manually without a file. Shared links at /repertoire/:id are public and viewable without logging in.',
  },
  {
    title: 'Notifications & Profile Management',
    category: 'Account',
    content:
      'Notifications: In the dashboard header, the bell icon polls every 30 seconds for LIKE, COMMENT, and SHARE notifications when other users interact with your uploaded songs. You can view unread counts, relative timestamps, mark individual notifications as read, or click "Mark all as read". ' +
      'Profile (/dashboard/profile): Users can update their name, email, and password. Changing the password requires entering the current password and a new password of at least 6 characters. ' +
      'Authentication: Users register at /register and sign in at /login. Accounts are currently activated immediately upon registration so users can sign in right away. Logging out clears local session tokens and returns to /login.',
  },
  {
    title: 'Admin Dashboard (/dashboard/admin)',
    category: 'Admin',
    content:
      'Only users with role ADMIN can access /dashboard/admin (protected by both frontend AdminRoute and backend AdminGuard). Tabs include: ' +
      '(1) Users & Songs: list all registered users (email, role badge, verified status, join date), toggle a user’s role between USER and ADMIN, expand any user to see their uploaded songs, and delete any song with confirmation. ' +
      '(2) Home Content: manage the Hero Slideshow image URLs and Featured Artist profiles (name, choir, image path, YouTube channel URL, highlighted songs) displayed on the public landing page. ' +
      '(3) Platform Stats: view total users, total songs, and total song categories. ' +
      '(4) Sarah AI: manage Sarah AI’s knowledge base (add, edit, enable/disable, delete knowledge entries), inspect all questions users have asked Sarah AI, filter low-confidence questions that need improvement, and click "Teach Sarah" to turn any low-confidence question directly into a new knowledge entry.',
  },
  {
    title: 'Troubleshooting Common Issues',
    category: 'Support',
    content:
      'Upload failed / error banner: Make sure the PDF is valid (.pdf, under 15 MB) and all required fields (Song Name, Artist/Composer, Category, Album, Description) are filled. If the session expired (401), log in again. ' +
      'PDF says "scanned document" or "could not confirm notes": Scanned image sheets can still be uploaded — InotaVault runs OCR automatically, and you can edit any field manually. ' +
      'YouTube preview won’t play inline: Some video owners disable embedding; click the external link icon next to the Choose button to open the video directly on YouTube, or pick another matching result. ' +
      'Can’t see Admin Panel: Only accounts with the ADMIN role see the Admin Panel link in the sidebar. Ask an existing administrator to promote your account from Admin Dashboard -> Users & Songs.',
  },
];
