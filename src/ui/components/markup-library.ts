import { annotationEngine, isHighlighterLayerAnnotation } from '../../annotations/engine';
import { canSaveMarkup, instantiateMarkup, markupBounds } from '../../annotations/markup';
import { studyMarkers } from '../../annotations/study-markers';
import { store } from '../../core/store';
import type { Annotation } from '../../core/types';
import { deleteMarkup, listMarkups, readMarkup, saveMarkup, updateMarkup, type MarkupEntry } from '../../io/markup-library';
import { getIconSvg as icon } from '../../utils/icons';
import { tr } from '../i18n';
import { beginMarkupPlacement } from './markup-placement';
import { showToast } from './toast';
import { panel } from './toolbar-panel';
import '../styles/markup-library.css';

// Only immutable built-ins are cached across openings, keyed by locale.
const stockPreviews = new Map<string, string>();

// Cache only a small thumbnail in the catalog. Placement always uses the original geometry.
function thumbnail(items: Annotation[]) {
  const box = markupBounds(items);
  const scale = Math.min(240 / Math.max(1, box.width), 112 / Math.max(1, box.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(box.width * scale) + 6;
  canvas.height = Math.ceil(box.height * scale) + 6;
  const ctx = canvas.getContext('2d')!;
  ctx.translate(3 - box.x * scale, 3 - box.y * scale);
  for (const highlighter of [true, false]) {
    for (const item of items) {
      if (isHighlighterLayerAnnotation(item) === highlighter) annotationEngine.stampSingleAnnotation(ctx, item, scale);
    }
  }
  return canvas.toDataURL();
}

export function addToMarkupLibrary(selection: Annotation[]) {
  if (!canSaveMarkup(selection)) {
    showToast(tr('Select items on one page without page links or external images.',
      'موارد را از یک صفحه و بدون پیوند داخلی یا تصویر خارجی انتخاب کنید.'), 'info');
    return;
  }
  try {
    const items = instantiateMarkup(selection, 0, { x: 0, y: 0 });
    const entry = {
      id: crypto.randomUUID(), created: Date.now(), preview: thumbnail(items),
      name: tr('New markup', 'نشانه جدید'), category: '',
    };
    editMarkup(entry, items);
  } catch {
    showToast(tr('Unable to copy this selection.', 'کپی این انتخاب ممکن نیست.'), 'error');
  }
}

function editMarkup(entry: MarkupEntry, items?: Annotation[], refresh?: () => void) {
  const title = items ? tr('Add to markup library', 'افزودن به کتابخانه نشانه‌ها') : tr('Edit markup', 'ویرایش نشانه');
  const dialog = panel(null, title, `
    <div class="markup-sample"><img alt=""></div>
    <form>
      <label>${tr('Name', 'نام')}<input name="label" dir="auto" maxlength="60" required autocomplete="off"></label>
      <label>${tr('Category', 'دسته‌بندی')}<input name="category" dir="auto" maxlength="40" list="markup-categories"
        placeholder="${tr('Unfiled', 'بدون دسته‌بندی')}" autocomplete="off"></label>
      <datalist id="markup-categories"></datalist>
      <small role="alert" hidden></small>
      <div class="markup-actions">
        ${items ? '' : `<button type="button" data-delete>${tr('Delete', 'حذف')}</button>`}
        <button type="submit">${tr('Save', 'ذخیره')}</button>
      </div>
    </form>`, 'markup-edit');
  dialog.querySelector('img')!.src = entry.preview;
  const form = dialog.querySelector('form')!;
  const name = form.querySelector<HTMLInputElement>('[name=label]')!;
  const category = form.querySelector<HTMLInputElement>('[name=category]')!;
  const alert = form.querySelector('small')!;
  name.value = entry.name;
  category.value = entry.category;
  name.select();
  void listMarkups().then(entries => {
    const categories = new Set(entries.map(e => e.category).filter(Boolean));
    for (const value of categories) form.querySelector('datalist')!.append(new Option(value));
  }).catch(() => { /* Category suggestions are optional. */ });

  async function persist(operation: () => Promise<void>) {
    const buttons = form.querySelectorAll('button');
    buttons.forEach(b => b.disabled = true);
    try {
      await operation();
      dialog.close();
      refresh?.();
      if (items) showToast(tr('Added to markup library', 'به کتابخانه نشانه‌ها اضافه شد'), 'success');
    } catch {
      buttons.forEach(b => b.disabled = false);
      alert.hidden = false;
      alert.textContent = tr('Could not update the library. Check available storage and try again.',
        'ذخیره تغییرات انجام نشد. فضای ذخیره‌سازی را بررسی کنید و دوباره تلاش کنید.');
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const label = name.value.trim();
    if (!label) {
      name.value = '';
      name.reportValidity();
      return;
    }
    const group = category.value.trim();
    void persist(() => items
      ? saveMarkup({ ...entry, name: label, category: group }, items)
      : updateMarkup(entry.id, label, group));
  };
  const remove = form.querySelector<HTMLButtonElement>('[data-delete]');
  if (remove) remove.onclick = () => {
    remove.textContent = tr('Confirm deletion', 'تأیید حذف');
    remove.onclick = () => void persist(() => deleteMarkup(entry.id));
  };
}

export function openMarkupLibrary(anchor: HTMLButtonElement) {
  const doc = store.activeDocument;
  if (!doc || doc.readOnly) return;
  const dialog = panel(anchor, tr('Markup library', 'کتابخانه نشانه‌ها'), `
    <div class="markup-tabs">
      <button data-stock>${tr('Built-in', 'پیش‌فرض')}</button>
      <button data-mine>${tr('My markups', 'نشانه‌های من')}</button>
    </div>
    <div class="markup-search">${icon('search', 15)}
      <input type="search" dir="auto" aria-label="${tr('Search', 'جستجو')}" placeholder="${tr('Search by name or category', 'جستجوی نام یا دسته‌بندی')}">
      <select aria-label="${tr('Category', 'دسته‌بندی')}"></select>
    </div>
    <div class="markup-results"></div>`, 'markup-library');
  const output = dialog.querySelector<HTMLElement>('.markup-results')!;
  const input = dialog.querySelector('input')!;
  const filter = dialog.querySelector('select')!;
  const stock = dialog.querySelector<HTMLButtonElement>('[data-stock]')!;
  const mine = dialog.querySelector<HTMLButtonElement>('[data-mine]')!;
  const defaults = studyMarkers(store.appSettings.language === 'fa');
  if (store.selectedAnnotationIds.size) {
    const save = document.createElement('button');
    save.className = 'markup-save-selection';
    save.innerHTML = icon('plus', 15) + tr('Save selection', 'ذخیره انتخاب');
    save.onclick = () => {
      const selection = store.selectedAnnotations;
      dialog.close();
      addToMarkupLibrary(selection);
    };
    dialog.append(save);
  }
  let entries: MarkupEntry[] = [];
  let personal = false;
  let loading = false;
  let failed = false;
  const message = (text: string) => {
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    status.textContent = text;
    output.replaceChildren(status);
  };

  async function load() {
    if (loading) return;
    loading = true;
    failed = false;
    render();
    try {
      entries = await listMarkups();
    } catch {
      failed = true;
    } finally {
      loading = false;
      if (dialog.open && personal) { categories(); render(); }
    }
  }

  const groupOf = (item: { category: string }) => item.category || tr('Unfiled', 'بدون دسته‌بندی');
  function categories() {
    const source = personal ? entries : defaults;
    const groups = new Set(source.map(groupOf));
    filter.replaceChildren(new Option(tr('All', 'همه'), ''));
    for (const group of groups) filter.append(new Option(group, group));
    filter.hidden = groups.size < 2;
  }

  function render() {
    stock.setAttribute('aria-pressed', String(!personal));
    mine.setAttribute('aria-pressed', String(personal));
    output.replaceChildren();
    output.scrollTop = 0;
    if (personal && loading) return message(tr('Loading…', 'در حال بارگذاری…'));
    if (personal && failed) return message(tr('Could not open your library.', 'باز کردن کتابخانه ممکن نیست.'));
    if (personal && !entries.length) return message(tr(
      'Select a drawing, text or multiple items on a page and choose “Add to markup library”.',
      'نوشته، شکل یا چند مورد را روی صفحه انتخاب کنید و «افزودن به کتابخانه نشانه‌ها» را بزنید.'));
    const query = input.value.trim().toLocaleLowerCase();
    const grids = new Map<string, HTMLElement>();
    for (const item of (personal ? entries : defaults)) {
      const category = groupOf(item);
      if (filter.value && filter.value !== category) continue;
      if (!`${item.name} ${category}`.toLocaleLowerCase().includes(query)) continue;
      let grid = grids.get(category);
      if (!grid) {
        const heading = document.createElement('h4');
        heading.dir = 'auto';
        heading.textContent = category;
        grid = document.createElement('div');
        grid.className = 'markup-grid';
        grids.set(category, grid);
        output.append(heading, grid);
      }
      const tile = document.createElement('div');
      const button = document.createElement('button');
      button.className = 'markup-item';
      button.title = item.name;
      const image = new Image();
      image.alt = '';
      image.loading = 'lazy';
      if ('items' in item) {
        const key = dialog.dir + ':' + item.id;
        if (!stockPreviews.has(key)) stockPreviews.set(key, thumbnail(item.items));
        image.src = stockPreviews.get(key)!;
      } else {
        image.src = item.preview;
        const edit = document.createElement('button');
        edit.className = 'markup-edit-btn';
        edit.innerHTML = icon('edit', 13);
        edit.title = tr('Edit', 'ویرایش') + ' · ' + item.name;
        edit.setAttribute('aria-label', edit.title);
        edit.onclick = () => editMarkup(item, undefined, load);
        tile.append(edit);
      }
      const text = document.createElement('span');
      text.dir = 'auto';
      text.textContent = item.name;
      button.append(image, text);
      button.onclick = async () => {
        try {
          const items = 'items' in item ? item.items : await readMarkup(item.id);
          if (!dialog.open || store.activeDocument !== doc) return;
          if (!items || !canSaveMarkup(items)) throw new Error('Missing markup');
          dialog.close();
          beginMarkupPlacement(items, image);
        } catch {
          message(tr('Could not load this item. Reopen the library and try again.', 'نشانه بارگذاری نشد. کتابخانه را دوباره باز کنید.'));
        }
      };
      tile.prepend(button);
      grid.append(tile);
    }
    if (!grids.size) message(tr('No matching markups', 'نشانه‌ای پیدا نشد'));
  }
  stock.onclick = () => { personal = false; input.value = ''; categories(); render(); };
  mine.onclick = () => {
    personal = true;
    input.value = '';
    filter.hidden = true;
    if (loading) render();
    else void load();
  };
  filter.onchange = render;
  categories();
  input.oninput = render;
  render();
}
