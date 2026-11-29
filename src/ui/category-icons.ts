/**
 * Curated, categorized icon catalog & editorial color palette for the
 * "New Category" studio modal, sidebar rail, and Goodnotes-style folder cards.
 */

export type CategoryIconGroupId =
  | 'study'
  | 'work'
  | 'science'
  | 'creative'
  | 'personal'
  | 'travel'
  | 'organize'
  | 'tools';

export interface CategoryIconEntry {
  id: string;
  labelEn: string;
  labelFa: string;
  group: CategoryIconGroupId;
  keywords: string[];
}

export interface CategoryIconGroup {
  id: CategoryIconGroupId;
  labelEn: string;
  labelFa: string;
  shortEn: string;
  shortFa: string;
}

export interface CategoryColorPreset {
  hex: string;
  nameEn: string;
  nameFa: string;
}

export const CATEGORY_COLOR_PRESETS: readonly CategoryColorPreset[] = [
  { hex: '#6366f1', nameEn: 'Indigo', nameFa: 'نیلی' },
  { hex: '#a78bfa', nameEn: 'Lavender', nameFa: 'یاسی' },
  { hex: '#38bdf8', nameEn: 'Sky Blue', nameFa: 'آبی آسمانی' },
  { hex: '#14b8a6', nameEn: 'Teal', nameFa: 'سبزآبی' },
  { hex: '#34d399', nameEn: 'Emerald', nameFa: 'زمردی' },
  { hex: '#84cc16', nameEn: 'Lime', nameFa: 'سبز لیمویی' },
  { hex: '#fbbf24', nameEn: 'Amber', nameFa: 'کهربایی' },
  { hex: '#f97316', nameEn: 'Tangerine', nameFa: 'نارنجی' },
  { hex: '#fb7185', nameEn: 'Coral Rose', nameFa: 'مرجانی' },
  { hex: '#f472b6', nameEn: 'Blossom', nameFa: 'صورتی' },
  { hex: '#c084fc', nameEn: 'Orchid', nameFa: 'ارغوانی' },
  { hex: '#94a3b8', nameEn: 'Slate', nameFa: 'طوسی' }
];

export const CATEGORY_ICON_GROUPS: readonly CategoryIconGroup[] = [
  { id: 'study', labelEn: 'Study & School', labelFa: 'تحصیل و آموزش', shortEn: 'Study', shortFa: 'تحصیل' },
  { id: 'work', labelEn: 'Work & Finance', labelFa: 'کار و مالی', shortEn: 'Work', shortFa: 'کار' },
  { id: 'science', labelEn: 'Science & Tech', labelFa: 'علم و فناوری', shortEn: 'Tech', shortFa: 'فناوری' },
  { id: 'creative', labelEn: 'Creative & Media', labelFa: 'هنر و رسانه', shortEn: 'Creative', shortFa: 'هنر' },
  { id: 'personal', labelEn: 'Personal & Life', labelFa: 'شخصی و زندگی', shortEn: 'Life', shortFa: 'شخصی' },
  { id: 'travel', labelEn: 'Travel & Nature', labelFa: 'سفر و طبیعت', shortEn: 'Travel', shortFa: 'سفر' },
  { id: 'organize', labelEn: 'Docs & Archive', labelFa: 'اسناد و بایگانی', shortEn: 'Docs', shortFa: 'اسناد' },
  { id: 'tools', labelEn: 'Ideas & Objects', labelFa: 'ایده و ابزار', shortEn: 'Tools', shortFa: 'ابزار' }
];

export const CATEGORY_ICONS: readonly CategoryIconEntry[] = [
  // Study & School (10)
  { id: 'book', labelEn: 'Book', labelFa: 'کتاب', group: 'study', keywords: ['read', 'reading', 'literature', 'study', 'textbook'] },
  { id: 'bookOpen', labelEn: 'Open Book', labelFa: 'کتاب باز', group: 'study', keywords: ['lecture', 'reading', 'novel', 'journal'] },
  { id: 'graduationCap', labelEn: 'Graduation', labelFa: 'دانشگاه', group: 'study', keywords: ['university', 'college', 'degree', 'academic', 'school', 'exam'] },
  { id: 'notebook', labelEn: 'Notebook', labelFa: 'دفترچه', group: 'study', keywords: ['notes', 'diary', 'class', 'journal'] },
  { id: 'library', labelEn: 'Library', labelFa: 'کتابخانه', group: 'study', keywords: ['books', 'shelf', 'research', 'archive'] },
  { id: 'pencil', labelEn: 'Pencil', labelFa: 'مداد', group: 'study', keywords: ['write', 'homework', 'draft', 'sketch'] },
  { id: 'ruler', labelEn: 'Geometry', labelFa: 'هندسه', group: 'study', keywords: ['math', 'architecture', 'measure', 'drafting'] },
  { id: 'calculator', labelEn: 'Calculator', labelFa: 'ماشین‌حساب', group: 'study', keywords: ['math', 'accounting', 'numbers', 'algebra', 'calculus'] },
  { id: 'languages', labelEn: 'Languages', labelFa: 'زبان‌ها', group: 'study', keywords: ['translate', 'vocabulary', 'grammar', 'english', 'persian'] },
  { id: 'school', labelEn: 'Campus', labelFa: 'مدرسه', group: 'study', keywords: ['academy', 'education', 'class', 'courses'] },

  // Work & Finance (10)
  { id: 'briefcase', labelEn: 'Briefcase', labelFa: 'کار و پروژه', group: 'work', keywords: ['work', 'job', 'office', 'business', 'career'] },
  { id: 'building', labelEn: 'Company', labelFa: 'شرکت', group: 'work', keywords: ['corporate', 'enterprise', 'office', 'hr'] },
  { id: 'calendar', labelEn: 'Planner', labelFa: 'برنامه‌ریزی', group: 'work', keywords: ['schedule', 'dates', 'events', 'agenda', 'meetings'] },
  { id: 'clipboard', labelEn: 'Checklist', labelFa: 'چک‌لیست', group: 'work', keywords: ['tasks', 'todo', 'plan', 'report'] },
  { id: 'chartBar', labelEn: 'Analytics', labelFa: 'آمار و نمودار', group: 'work', keywords: ['metrics', 'data', 'stats', 'dashboard', 'kpi'] },
  { id: 'trendingUp', labelEn: 'Growth', labelFa: 'رشد و بازار', group: 'work', keywords: ['stocks', 'investing', 'finance', 'sales', 'strategy'] },
  { id: 'target', labelEn: 'Goals', labelFa: 'اهداف', group: 'work', keywords: ['okr', 'focus', 'roadmap', 'milestones'] },
  { id: 'presentation', labelEn: 'Slides', labelFa: 'ارائه', group: 'work', keywords: ['deck', 'pitch', 'keynote', 'meeting'] },
  { id: 'receipt', labelEn: 'Invoices', labelFa: 'فاکتورها', group: 'work', keywords: ['bills', 'taxes', 'expenses', 'accounting'] },
  { id: 'banknote', labelEn: 'Budget', labelFa: 'مالی و بودجه', group: 'work', keywords: ['money', 'cash', 'banking', 'salary', 'finance'] },

  // Science & Tech (10)
  { id: 'code', labelEn: 'Code', labelFa: 'برنامه‌نویسی', group: 'science', keywords: ['dev', 'programming', 'software', 'engineering', 'web'] },
  { id: 'terminal', labelEn: 'Terminal', labelFa: 'ترمینال', group: 'science', keywords: ['cli', 'linux', 'shell', 'bash', 'devops', 'sysadmin'] },
  { id: 'cpu', labelEn: 'Hardware', labelFa: 'سخت‌افزار', group: 'science', keywords: ['chip', 'electronics', 'computer', 'ai', 'embedded'] },
  { id: 'database', labelEn: 'Database', labelFa: 'پایگاه داده', group: 'science', keywords: ['sql', 'storage', 'backend', 'server', 'data'] },
  { id: 'atom', labelEn: 'Physics', labelFa: 'فیزیک', group: 'science', keywords: ['science', 'quantum', 'nuclear', 'stem', 'react'] },
  { id: 'flask', labelEn: 'Chemistry', labelFa: 'شیمی', group: 'science', keywords: ['lab', 'experiment', 'science', 'research'] },
  { id: 'microscope', labelEn: 'Biology', labelFa: 'زیست‌شناسی', group: 'science', keywords: ['lab', 'medical', 'cells', 'research'] },
  { id: 'dna', labelEn: 'Genetics', labelFa: 'ژنتیک', group: 'science', keywords: ['bio', 'medicine', 'biotech', 'life'] },
  { id: 'telescope', labelEn: 'Astronomy', labelFa: 'نجوم', group: 'science', keywords: ['space', 'stars', 'physics', 'cosmos'] },
  { id: 'wifi', labelEn: 'Network', labelFa: 'شبکه', group: 'science', keywords: ['internet', 'cloud', 'wireless', 'iot'] },

  // Creative & Media (9)
  { id: 'palette', labelEn: 'Design', labelFa: 'طراحی و رنگ', group: 'creative', keywords: ['art', 'ui', 'ux', 'color', 'painting', 'creative'] },
  { id: 'brush', labelEn: 'Illustration', labelFa: 'نقاشی', group: 'creative', keywords: ['draw', 'art', 'paint', 'sketch', 'studio'] },
  { id: 'camera', labelEn: 'Photography', labelFa: 'عکاسی', group: 'creative', keywords: ['photo', 'lens', 'memories', 'visual'] },
  { id: 'film', labelEn: 'Cinema', labelFa: 'فیلم و سینما', group: 'creative', keywords: ['video', 'movies', 'editing', 'storyboard'] },
  { id: 'music', labelEn: 'Music', labelFa: 'موسیقی', group: 'creative', keywords: ['sheet', 'piano', 'guitar', 'theory', 'songs'] },
  { id: 'headphones', labelEn: 'Audio', labelFa: 'صوت و پادکست', group: 'creative', keywords: ['podcast', 'sound', 'playlist', 'listen'] },
  { id: 'mic', labelEn: 'Voice', labelFa: 'صدا و ضبط', group: 'creative', keywords: ['speech', 'podcast', 'interview', 'recording'] },
  { id: 'feather', labelEn: 'Writing', labelFa: 'نویسندگی', group: 'creative', keywords: ['poetry', 'essay', 'author', 'story', 'manuscript'] },
  { id: 'image', labelEn: 'Gallery', labelFa: 'گالری', group: 'creative', keywords: ['pictures', 'moodboard', 'posters', 'media'] },

  // Personal & Life (9)
  { id: 'home', labelEn: 'Home', labelFa: 'خانه', group: 'personal', keywords: ['house', 'family', 'personal', 'interior', 'living'] },
  { id: 'heart', labelEn: 'Favorites', labelFa: 'علاقه‌مندی‌ها', group: 'personal', keywords: ['love', 'health', 'wellness', 'wishlist'] },
  { id: 'user', labelEn: 'Personal', labelFa: 'شخصی', group: 'personal', keywords: ['me', 'profile', 'private', 'self'] },
  { id: 'users', labelEn: 'Family & Team', labelFa: 'خانواده و تیم', group: 'personal', keywords: ['people', 'friends', 'group', 'community'] },
  { id: 'coffee', labelEn: 'Daily Journal', labelFa: 'روزمره', group: 'personal', keywords: ['cafe', 'morning', 'routine', 'relax', 'lifestyle'] },
  { id: 'utensils', labelEn: 'Recipes', labelFa: 'آشپزی', group: 'personal', keywords: ['food', 'cooking', 'meal', 'kitchen', 'diet'] },
  { id: 'dumbbell', labelEn: 'Fitness', labelFa: 'ورزش', group: 'personal', keywords: ['gym', 'workout', 'training', 'sports', 'health'] },
  { id: 'medkit', labelEn: 'Health', labelFa: 'سلامت و پزشکی', group: 'personal', keywords: ['medical', 'doctor', 'records', 'clinic', 'pharmacy'] },
  { id: 'pawPrint', labelEn: 'Pets', labelFa: 'حیوانات خانگی', group: 'personal', keywords: ['dog', 'cat', 'vet', 'animal'] },

  // Travel & Nature (8)
  { id: 'globe', labelEn: 'World', labelFa: 'جهان', group: 'travel', keywords: ['geography', 'international', 'web', 'atlas'] },
  { id: 'compass', labelEn: 'Explore', labelFa: 'کاوش', group: 'travel', keywords: ['navigation', 'adventure', 'guide', 'direction'] },
  { id: 'mapPin', labelEn: 'Places', labelFa: 'مکان‌ها', group: 'travel', keywords: ['map', 'location', 'city', 'itinerary'] },
  { id: 'plane', labelEn: 'Travel', labelFa: 'سفر', group: 'travel', keywords: ['flight', 'trip', 'vacation', 'tickets', 'boarding'] },
  { id: 'mountain', labelEn: 'Outdoors', labelFa: 'کوه و طبیعت', group: 'travel', keywords: ['hiking', 'camping', 'nature', 'trail'] },
  { id: 'sun', labelEn: 'Summer & Mood', labelFa: 'آفتاب', group: 'travel', keywords: ['weather', 'day', 'energy', 'bright'] },
  { id: 'leaf', labelEn: 'Nature', labelFa: 'طبیعت و گیاه', group: 'travel', keywords: ['garden', 'eco', 'botany', 'plants', 'green'] },
  { id: 'flame', labelEn: 'Streaks', labelFa: 'انگیزه و هدف', group: 'travel', keywords: ['fire', 'hot', 'urgent', 'passion', 'habits'] },

  // Docs & Archive (8)
  { id: 'folder', labelEn: 'Folder', labelFa: 'پوشه', group: 'organize', keywords: ['files', 'directory', 'general', 'collection'] },
  { id: 'star', labelEn: 'Starred', labelFa: 'مهم و ستاره‌دار', group: 'organize', keywords: ['important', 'priority', 'top', 'featured'] },
  { id: 'bookmark', labelEn: 'Reading List', labelFa: 'نشانک‌ها', group: 'organize', keywords: ['saved', 'later', 'articles', 'papers'] },
  { id: 'tag', labelEn: 'Labels', labelFa: 'برچسب', group: 'organize', keywords: ['topic', 'price', 'category', 'tag'] },
  { id: 'archive', labelEn: 'Archive', labelFa: 'بایگانی', group: 'organize', keywords: ['box', 'old', 'backup', 'history', 'records'] },
  { id: 'inbox', labelEn: 'Inbox', labelFa: 'ورودی', group: 'organize', keywords: ['incoming', 'triage', 'unsorted', 'mail'] },
  { id: 'pin', labelEn: 'Pinned', labelFa: 'سنجاق‌شده', group: 'organize', keywords: ['important', 'sticky', 'quick', 'reference'] },
  { id: 'paperclip', labelEn: 'Attachments', labelFa: 'پیوست‌ها', group: 'organize', keywords: ['forms', 'contracts', 'docs', 'clip'] },

  // Ideas & Objects (8)
  { id: 'lightbulb', labelEn: 'Ideas', labelFa: 'ایده‌ها', group: 'tools', keywords: ['brainstorm', 'inspiration', 'innovation', 'concepts'] },
  { id: 'rocket', labelEn: 'Launches', labelFa: 'شروع و پرتاب', group: 'tools', keywords: ['startup', 'product', 'ship', 'sprint', 'fast'] },
  { id: 'shield', labelEn: 'Legal & IDs', labelFa: 'اسناد رسمی', group: 'tools', keywords: ['security', 'insurance', 'passport', 'contract', 'law'] },
  { id: 'lock', labelEn: 'Private', labelFa: 'خصوصی', group: 'tools', keywords: ['vault', 'secret', 'secure', 'confidential'] },
  { id: 'key', labelEn: 'Access', labelFa: 'کلید و دسترسی', group: 'tools', keywords: ['passwords', 'licenses', 'credentials', 'keys'] },
  { id: 'wrench', labelEn: 'DIY & Manuals', labelFa: 'فنی و راهنما', group: 'tools', keywords: ['tools', 'repair', 'manual', 'guides', 'workshop'] },
  { id: 'trophy', labelEn: 'Achievements', labelFa: 'دستاوردها', group: 'tools', keywords: ['award', 'win', 'certificates', 'goals'] },
  { id: 'gift', labelEn: 'Wishlist', labelFa: 'هدیه و خرید', group: 'tools', keywords: ['shopping', 'presents', 'celebration', 'events'] }
];

const ICON_BY_ID = new Map<string, CategoryIconEntry>(
  CATEGORY_ICONS.map(entry => [entry.id, entry])
);

const GROUP_BY_ID = new Map<CategoryIconGroupId, CategoryIconGroup>(
  CATEGORY_ICON_GROUPS.map(group => [group.id, group])
);

export function getCategoryIconMeta(iconId: string): CategoryIconEntry | undefined {
  return ICON_BY_ID.get(iconId);
}

export function getCategoryIconGroupMeta(groupId: CategoryIconGroupId): CategoryIconGroup | undefined {
  return GROUP_BY_ID.get(groupId);
}

export function filterCategoryIcons(
  query: string,
  group: CategoryIconGroupId | 'all'
): CategoryIconEntry[] {
  const normalized = query.trim().toLowerCase();
  return CATEGORY_ICONS.filter(entry => {
    if (group !== 'all' && entry.group !== group) {
      return false;
    }
    if (!normalized) return true;
    if (entry.id.toLowerCase().includes(normalized)) return true;
    if (entry.labelEn.toLowerCase().includes(normalized)) return true;
    if (entry.labelFa.toLowerCase().includes(normalized)) return true;
    return entry.keywords.some(kw => kw.toLowerCase().includes(normalized));
  });
}
