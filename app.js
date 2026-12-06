const byId = (id) => document.getElementById(id);
const grid = byId('grid');
const viewer = byId('viewer');
const media = byId('media');
const form = byId('connection');
const loadMore = byId('load-more');
const searchInput = byId('tags');
const initialTags = new URLSearchParams(location.search).get('tags');
if (initialTags) searchInput.value = initialTags;
const defaults = { site: 'https://e926.net', username: '', limit: 24, thumb: 'preview', gap: 7 };
const configFields = [...Object.keys(defaults), 'key'];

function siteOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin;
  } catch {
    return null;
  }
  return null;
}

function preferences(value) {
  return {
    site: siteOrigin(value?.site ?? value?.baseUrl) || defaults.site,
    username: typeof value?.username === 'string' ? value.username.trim() : '',
    limit: [24, 48, 75, 100].includes(Number(value?.limit)) ? Number(value.limit) : defaults.limit,
    thumb: ['preview', 'sample', 'original'].includes(value?.thumb) ? value.thumb : defaults.thumb,
    gap: Number.isInteger(value?.gap) && value.gap >= 0 && value.gap <= 14 ? value.gap : defaults.gap,
  };
}

function populateSettings(settings = connection) {
  for (const field of configFields) form.elements.namedItem(field).value = settings[field] ?? '';
}

function applySpacing() {
  document.documentElement.style.setProperty('--tile-gap', connection.gap + 'px');
}

function storedConnection() {
  try {
    return JSON.parse(localStorage.getItem('bview.connection')) || {};
  } catch {
    return {};
  }
}

const savedConnection = storedConnection();
let connection = {
  ...preferences(savedConnection),
  key: siteOrigin(savedConnection.site) && typeof savedConnection.key === 'string' ? savedConnection.key : '',
};
let favoritesMode = false;
let timer;
let feed;
let current = 0;
let swipe;
let moving = false;
const favoriteStates = new Map();
const pendingFavorites = new Set();
const slideshowImageCache = new Map();
const tagCategoryCache = new Map();
const pendingTagCategories = new Map();
const tagCategoryNames = ['general', 'artist', 'contributor', 'copyright', 'character', 'species', 'invalid', 'meta', 'lore'];
let nextRequest = 0;
let searchMarqueeFrame = 0;
let searchMarqueeTime = 0;
let searchMarqueePause = 0;
let searchMarqueeDirection = 1;

function stopSearchMarquee() {
  cancelAnimationFrame(searchMarqueeFrame);
  searchMarqueeFrame = 0;
  searchMarqueeTime = 0;
}

function animateSearchMarquee(time) {
  if (document.activeElement === searchInput || matchMedia('(prefers-reduced-motion: reduce)').matches) {
    stopSearchMarquee();
    return;
  }
  const maxScroll = searchInput.scrollWidth - searchInput.clientWidth;
  if (maxScroll <= 1) {
    searchInput.scrollLeft = 0;
    stopSearchMarquee();
    return;
  }
  if (!searchMarqueeTime) searchMarqueeTime = time;
  const elapsed = Math.min(time - searchMarqueeTime, 50);
  searchMarqueeTime = time;
  if (time >= searchMarqueePause) {
    searchInput.scrollLeft += searchMarqueeDirection * elapsed * .035;
    if (searchInput.scrollLeft <= 0 || searchInput.scrollLeft >= maxScroll) {
      searchInput.scrollLeft = Math.max(0, Math.min(searchInput.scrollLeft, maxScroll));
      searchMarqueeDirection *= -1;
      searchMarqueePause = time + 650;
    }
  }
  searchMarqueeFrame = requestAnimationFrame(animateSearchMarquee);
}

function startSearchMarquee() {
  stopSearchMarquee();
  if (document.activeElement !== searchInput) {
    searchMarqueePause = performance.now() + 700;
    searchMarqueeFrame = requestAnimationFrame(animateSearchMarquee);
  }
}

function route() {
  const settings = location.hash === '#settings';
  byId('browse').hidden = settings;
  byId('settings').hidden = !settings;
  byId('settings-link').closest('nav').hidden = settings;
  if (settings) {
    if (viewer.open) viewer.close();
    populateSettings();
  } else if (!feed) {
    resetFeed();
  }
}

function apiURL(account, path, params = {}) {
  const url = new URL(path, account.site);
  const contact = account.username ? ' (by ' + account.username + ')' : '';
  url.search = new URLSearchParams({ ...params, _client: 'Bview/0.1' + contact });
  return url;
}

async function request(url, options) {
  const wait = Math.max(0, nextRequest - Date.now());
  nextRequest = Date.now() + wait + 550;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  let response;
  try {
    const timeout = AbortSignal.timeout(15000);
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    response = await fetch(url, { ...options, signal, credentials: 'omit', redirect: 'error' });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new Error('Could not reach ' + url.host + '. Check your connection or whether the site allows browser requests (CORS).');
  }
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new Error('Access denied. Check your connection settings and API permissions.');
    if ([429, 503].includes(response.status)) throw new Error('The site is busy or rate limited. Wait a moment and retry.');
    throw new Error('The site returned HTTP ' + response.status + '.');
  }
  return response;
}

function mediaURLs(...values) {
  const urls = new Set();
  for (const value of values) {
    if (typeof value !== 'string' || !value.trim()) continue;
    try {
      const url = new URL(value, connection.site);
      if (url.protocol === 'https:' && !url.username && !url.password) urls.add(url.href);
    } catch {
      continue;
    }
  }
  return [...urls];
}

function tagCategoryName(category) {
  if (typeof category === 'number') return tagCategoryNames[category] ?? null;
  return typeof category === 'string' && tagCategoryNames.includes(category) ? category : null;
}

function normalizePost(post) {
  const id = Number(post?.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const files = post.files;
  const originals = mediaURLs(files?.original?.url, post.file?.url, post.file_url);
  const samples = mediaURLs(files?.sample?.webp, files?.sample?.jpg, files?.sample?.url, post.sample?.url, post.sample_url);
  const previews = mediaURLs(files?.preview?.webp, files?.preview?.jpg, files?.preview?.url, post.preview?.url, post.preview_url);
  const video = files?.video?.has === true || /^(webm|mp4)$/i.test(files?.meta?.ext ?? post.file?.ext ?? '') ||
    originals.some((url) => /\.(webm|mp4)$/i.test(new URL(url).pathname));
  const variants = files?.video?.variants;
  const videos = video ? mediaURLs(variants?.mp4?.url, variants?.mp4, files?.video?.original?.url, ...originals) : [];
  const stills = video ? [] : originals;
  const preferred = { preview: previews, sample: samples, original: stills }[connection.thumb];
  const thumbnail = mediaURLs(...previews, ...samples, ...preferred, ...stills);
  const pictures = mediaURLs(...stills, ...samples, ...previews);
  const rawTags = post.tags || {};
  const tagValues = Array.isArray(rawTags) ? rawTags : Object.values(rawTags).flat();
  const tagNames = [...new Set(tagValues.filter((tag) => typeof tag === 'string'))];
  const tags = Object.fromEntries(tagCategoryNames.map((category) => [
    category,
    Array.isArray(rawTags[category]) ? rawTags[category].filter((tag) => typeof tag === 'string') : [],
  ]));
  for (const [category, names] of Object.entries(tags)) {
    for (const name of names) tagCategoryCache.set(name, category);
  }
  const pools = [...new Set([
    ...(Array.isArray(post.pools) ? post.pools : []),
    ...(Array.isArray(post.pool_ids) ? post.pool_ids : []),
  ].map((pool) => Number(typeof pool === 'object' && pool !== null ? pool.id : pool))
    .filter((poolId) => Number.isSafeInteger(poolId) && poolId > 0))];
  return { id, thumbnail, pictures, videos, tags, tagNames, pools, video, favorited: post.is_favorited === true };
}

function loadMedia(element, urls, onFailure) {
  // Try ordinary embedding first. Some CDNs require a CORS-enabled media request.
  const attempts = urls.flatMap((url) => [{ url, cors: false }, { url, cors: true }]);
  let index = 0;
  function next() {
    const attempt = attempts[index++];
    if (!attempt) {
      element.removeEventListener('error', next);
      onFailure();
      return;
    }
    if (attempt.cors) element.crossOrigin = 'anonymous';
    else element.removeAttribute('crossorigin');
    element.src = attempt.url;
  }
  element.addEventListener('error', next);
  next();
}

function cacheSlideImage(post, preload = false) {
  if (!post.pictures.length || (preload && post.video)) return null;
  const key = JSON.stringify([connection.site, post.id, post.pictures]);
  const cached = slideshowImageCache.get(key);
  if (cached) return cached;

  const image = new Image();
  image.alt = 'Post ' + post.id;
  image.draggable = false;
  image.decoding = 'async';
  image.loading = 'eager';
  slideshowImageCache.set(key, image);
  loadMedia(image, post.pictures, () => {
    if (slideshowImageCache.get(key) === image) slideshowImageCache.delete(key);
    if (media.firstChild !== image) return;
    const url = post.videos[0] || post.pictures[0];
    if (!url) {
      media.textContent = 'No media URL was provided. Try opening the image page.';
      return;
    }
    const link = document.createElement('a');
    link.className = 'button secondary';
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Open media directly ↗';
    media.replaceChildren(link);
  });
  return image;
}

async function loadTagCategories(names) {
  const missing = [...new Set(names)].filter((name) => !tagCategoryCache.has(name) && !pendingTagCategories.has(name));
  const batches = [];
  for (let offset = 0; offset < missing.length; offset += 80) {
    const batch = missing.slice(offset, offset + 80);
    const task = (async () => {
      const url = apiURL(connection, '/tags.json', {
        'search[name]': batch.join(','),
        limit: batch.length,
      });
      const response = await request(url);
      const result = await response.json();
      if (!Array.isArray(result)) throw new Error('The site did not return tag categories.');
      for (const tag of result) {
        const category = tagCategoryName(tag?.category);
        if (typeof tag?.name === 'string' && category) tagCategoryCache.set(tag.name, category);
      }
      for (const name of batch) {
        if (!tagCategoryCache.has(name)) tagCategoryCache.set(name, null);
      }
    })();
    for (const name of batch) pendingTagCategories.set(name, task);
    batches.push(task);
  }
  const tasks = [...new Set(names.map((name) => pendingTagCategories.get(name)).filter(Boolean))];
  let failure;
  try {
    const results = await Promise.allSettled(tasks);
    failure = results.find((result) => result.status === 'rejected');
  } finally {
    for (const task of batches) {
      for (const [name, pending] of pendingTagCategories) {
        if (pending === task) pendingTagCategories.delete(name);
      }
    }
  }
  if (failure?.status === 'rejected') throw failure.reason;
}

function preloadUpcomingImages() {
  if (!feed) return;
  let preloaded = 0;
  for (let index = current + 1; index < feed.posts.length && preloaded < 3; index++) {
    const post = feed.posts[index];
    if (post.video || !post.pictures.length) continue;
    cacheSlideImage(post, true);
    preloaded++;
  }
}

function appendTile(post, index) {
  const tile = document.createElement('button');
  tile.className = 'tile';
  tile.type = 'button';
  tile.setAttribute('aria-label', 'Open post ' + post.id);
  const fallback = document.createElement('span');
  fallback.textContent = 'Post #' + post.id;
  tile.append(fallback);
  if (post.thumbnail.length) {
    const image = new Image();
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    fallback.hidden = true;
    loadMedia(image, post.thumbnail, () => {
      image.hidden = true;
      fallback.hidden = false;
    });
    tile.append(image);
  }
  if (post.video) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'Video';
    tile.append(badge);
  }
  tile.addEventListener('click', () => {
    current = index;
    showSlide();
    viewer.showModal();
  });
  grid.append(tile);
}

function isFavoritesSearch(tags) {
  return Boolean(connection.username && tags.trim().split(/\s+/).includes('fav:' + connection.username));
}

function resetFeed() {
  if (viewer.open) viewer.close();
  feed?.controller.abort();
  favoritesMode = isFavoritesSearch(byId('tags').value);
  feed = {
    controller: new AbortController(),
    posts: [],
    seen: new Set(),
    page: 1,
    tags: byId('tags').value.trim(),
    loading: false,
    ended: false,
    failed: false,
  };
  grid.replaceChildren();
  byId('source').textContent = new URL(connection.site).host;
  byId('browse-title').textContent = favoritesMode ? 'Favorites' : 'Browse posts';
  byId('favorites').setAttribute('aria-pressed', String(favoritesMode));
  void loadPage();
}

async function loadPage() {
  const active = feed;
  if (!active || active.loading || active.ended) return;
  active.loading = true;
  active.failed = false;
  loadMore.hidden = true;
  byId('feed-status').textContent = 'Loading posts…';
  try {
    const query = { limit: connection.limit, page: active.page };
    query.tags = active.tags;
    const url = apiURL(connection, '/posts.json', query);
    const response = await request(url, {
      signal: active.controller.signal,
    });
    const result = await response.json();
    const batch = Array.isArray(result) ? result : result.posts;
    if (!Array.isArray(batch)) throw new Error('The site did not return a compatible post list.');
    if (active !== feed) return;
    active.page++;
    active.ended = batch.length < connection.limit;
    for (const raw of batch) {
      const post = normalizePost(raw);
      if (!post || active.seen.has(post.id)) continue;
      if (favoritesMode) favoriteStates.set(favoriteKey(post), true);
      active.seen.add(post.id);
      appendTile(post, active.posts.length);
      active.posts.push(post);
    }
    byId('feed-status').textContent = active.ended ? (active.posts.length ? 'You’ve reached the end.' : 'No posts found.') : '';
  } catch (error) {
    if (active !== feed || error.name === 'AbortError') return;
    active.failed = true;
    byId('feed-status').textContent = error.message;
  } finally {
    active.loading = false;
    if (active === feed) {
      loadMore.textContent = active.failed ? 'Retry' : 'Load more';
      loadMore.hidden = active.ended;
      if (viewer.open) updateSlideControls();
      if (!active.failed && !active.ended) {
        observer.unobserve(byId('sentinel'));
        observer.observe(byId('sentinel'));
      }
    }
  }
}

function favoriteKey(post) {
  return JSON.stringify([connection.site, connection.username, post.id]);
}

function updateSlideControls() {
  const post = feed.posts[current];
  const key = favoriteKey(post);
  byId('position').textContent = 'Post #' + post.id + ' · ' + (current + 1) + ' / ' + feed.posts.length;
  const favorite = byId('favorite');
  const isFavorite = favoriteStates.get(key) ?? post.favorited;
  favorite.disabled = pendingFavorites.has(key);
  favorite.setAttribute('aria-pressed', String(isFavorite));
  const label = pendingFavorites.has(key) ? 'Saving favorite' : isFavorite ? 'Remove from favorites' : 'Add to favorites';
  favorite.setAttribute('aria-label', label);
  favorite.title = label;
  byId('show-tags').disabled = !post.tagNames.length;
}

function showSlide() {
  const post = feed.posts[current];
  function showPicture() {
    const image = cacheSlideImage(post);
    if (!image) {
      media.textContent = 'No media URL was provided. Try opening the image page.';
      return;
    }
    media.replaceChildren(image);
  }
  if (post.videos.length) {
    const video = document.createElement('video');
    video.controls = true;
    video.playsInline = true;
    media.replaceChildren(video);
    loadMedia(video, post.videos, () => {
      if (media.firstChild === video) showPicture();
    });
  } else {
    showPicture();
  }
  preloadUpcomingImages();
  byId('post-link').href = new URL('/posts/' + post.id, connection.site).href;
  byId('viewer-status').textContent = '';
  updateSlideControls();
  if (!byId('tag-sheet').hidden) showTags();
}

function hideTags() {
  byId('tag-sheet').hidden = true;
  byId('show-tags').setAttribute('aria-expanded', 'false');
}

async function showTags() {
  const post = feed.posts[current];
  if (!post.tagNames.length) {
    hideTags();
    return;
  }
  const status = byId('tag-status');
  status.textContent = 'Loading tag categories…';
  byId('tag-sheet').hidden = false;
  byId('show-tags').setAttribute('aria-expanded', 'true');
  let categoryError = '';
  try {
    await loadTagCategories(post.tagNames);
  } catch (error) {
    categoryError = error.message;
  }
  if (feed?.posts[current] !== post || byId('tag-sheet').hidden) return;

  const grouped = new Map(tagCategoryNames.map((category) => [category, []]));
  const unclassified = [];
  for (const tag of post.tagNames) {
    const category = tagCategoryCache.get(tag);
    if (typeof category === 'string' && grouped.has(category)) grouped.get(category).push(tag);
    else unclassified.push(tag);
  }
  if (unclassified.length) grouped.set('uncategorized', unclassified);
  const groups = [...grouped].filter(([, tags]) => tags.length).map(([category, tags]) => {
    const section = document.createElement('section');
    section.className = 'tag-category';
    const heading = document.createElement('h3');
    heading.textContent = category === 'uncategorized' ? 'Uncategorized' : category[0].toUpperCase() + category.slice(1);
    const tagList = document.createElement('div');
    tagList.className = 'tag-category-list';
    for (const tag of tags) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary';
      button.textContent = tag;
      button.addEventListener('click', () => {
        const input = byId('tags');
        input.value = [...new Set([...input.value.trim().split(/\s+/).filter(Boolean), tag])].join(' ');
        resetFeed();
        window.scrollTo(0, 0);
      });
      tagList.append(button);
    }
    section.append(heading, tagList);
    return section;
  });
  byId('post-tags').replaceChildren(...groups);
  status.textContent = categoryError ? 'Could not load tag categories: ' + categoryError :
    unclassified.length ? 'Some tag categories were unavailable.' : '';
  const poolLink = byId('go-to-pool');
  const poolId = post.pools[0];
  poolLink.hidden = !poolId;
  if (poolId) {
    const poolSearch = new URL(location.pathname, location.origin);
    poolSearch.searchParams.set('tags', 'pool:' + poolId);
    poolLink.href = poolSearch.href;
  }
  byId('tag-sheet').hidden = false;
  byId('show-tags').setAttribute('aria-expanded', 'true');
}

function accountHeaders(account) {
  const bytes = new TextEncoder().encode(account.username + ':' + account.key);
  return { Authorization: 'Basic ' + btoa(String.fromCharCode(...bytes)) };
}

async function advance(delta) {
  const active = feed;
  const index = current;
  const target = index + delta;
  if (target < 0 || moving) return;
  if (target >= active.posts.length && !active.ended) {
    moving = true;
    try {
      await loadPage();
    } finally {
      moving = false;
    }
  }
  if (!viewer.open || feed !== active || current !== index) return;
  if (target < active.posts.length) {
    current = target;
    showSlide();
    const element = media.querySelector('img, video');
    if (element && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      element.animate([
        { transform: 'translateX(' + (delta * 18) + '%)', opacity: .55 },
        { transform: 'translateX(0)', opacity: 1 },
      ], { duration: 180, easing: 'ease-out' });
    }
  } else if (active.failed) {
    byId('viewer-status').textContent = byId('feed-status').textContent;
  }
}

async function toggleFavorite() {
  const post = feed.posts[current];
  const account = connection;
  const key = favoriteKey(post);
  const status = byId('viewer-status');
  if (!account.username || !account.key) {
    status.textContent = 'Enter your username and API key in Settings to add favorites.';
    return;
  }
  if (pendingFavorites.has(key)) return;
  const removing = favoriteStates.get(key) ?? post.favorited;
  pendingFavorites.add(key);
  status.textContent = '';
  updateSlideControls();
  let message = removing ? 'Removed from your favorites.' : 'Added to your favorites.';
  try {
    if (removing) {
      await request(apiURL(account, '/favorites/' + post.id + '.json'), {
        method: 'DELETE',
        headers: accountHeaders(account),
      });
    } else {
      await request(apiURL(account, '/favorites.json'), {
        method: 'POST',
        body: new URLSearchParams({ post_id: post.id, login: account.username, api_key: account.key }),
      });
    }
    favoriteStates.set(key, !removing);
  } catch (error) {
    message = error.message;
  } finally {
    pendingFavorites.delete(key);
    if (viewer.open) {
      updateSlideControls();
      if (connection === account && feed.posts[current] === post) status.textContent = message;
    }
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const values = new FormData(form);
  const origin = siteOrigin(values.get('site'));
  const status = byId('settings-status');
  if (!origin) {
    status.textContent = 'Enter an HTTPS site origin, such as https://e926.net.';
    return;
  }
  const key = values.get('key').trim();
  if (origin !== connection.site && key && key === connection.key) {
    form.elements.namedItem('key').value = '';
    status.textContent = 'Enter an API key for the new site or leave the field blank.';
    return;
  }
  const settings = preferences({
    ...Object.fromEntries(values), site: origin, gap: Number(values.get('gap')),
  });
  connection = { ...settings, key };
  applySpacing();
  feed?.controller.abort();
  feed = null;
  try {
    localStorage.setItem('bview.connection', JSON.stringify(connection));
  } catch {
    status.textContent = 'Saved for this tab. Browser storage was unavailable.';
    return;
  }
  location.hash = '';
});

byId('export').addEventListener('click', () => {
  const blob = new Blob([JSON.stringify(preferences(connection), null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'bview-settings.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const importFile = byId('import-file');
byId('import').addEventListener('click', () => importFile.click());
importFile.addEventListener('change', async () => {
  if (!importFile.files.length) return;
  const status = byId('settings-status');
  try {
    const value = JSON.parse(await importFile.files[0].text());
    if (!siteOrigin(value?.site ?? value?.baseUrl)) throw new Error();
    populateSettings(preferences({ ...value, thumb: value.thumb ?? value.thumbSize }));
    status.textContent = 'Review the imported settings and save.';
  } catch {
    status.textContent = 'Choose a valid Bview or Booru Glide settings file.';
  } finally {
    importFile.value = '';
  }
});

byId('reset').addEventListener('click', () => {
  try { localStorage.removeItem('bview.connection'); } catch {}
  connection = { ...defaults, key: '' };
  favoritesMode = false;
  favoriteStates.clear();
  feed?.controller.abort();
  feed = null;
  populateSettings();
  applySpacing();
  byId('settings-status').textContent = 'Local settings cleared.';
});

const observer = new IntersectionObserver(([entry]) => {
  if (entry.isIntersecting && feed && !feed.failed && !byId('browse').hidden) void loadPage();
}, { rootMargin: '300px' });
observer.observe(byId('sentinel'));

byId('search').addEventListener('submit', (event) => {
  event.preventDefault();
  resetFeed();
  window.scrollTo(0, 0);
});
searchInput.addEventListener('focus', stopSearchMarquee);
searchInput.addEventListener('blur', startSearchMarquee);
searchInput.addEventListener('input', () => {
  if (document.activeElement !== searchInput) startSearchMarquee();
});
startSearchMarquee();
loadMore.addEventListener('click', () => void loadPage());
byId('close').addEventListener('click', () => viewer.close());
byId('favorite').addEventListener('click', () => void toggleFavorite());
byId('favorites').addEventListener('click', () => {
  favoritesMode = isFavoritesSearch(byId('tags').value);
  if (favoritesMode) {
    favoritesMode = false;
    byId('tags').value = 'order:hot';
  } else {
    if (!connection.username) {
      byId('feed-status').textContent = 'Enter your username in Settings to browse favorites.';
      return;
    }
    favoritesMode = true;
    byId('tags').value = 'fav:' + connection.username;
  }
  resetFeed();
  window.scrollTo(0, 0);
});
const magic = byId('magic');
const magicMenu = byId('magic-menu');
function closeMagicMenu() {
  magicMenu.hidden = true;
  magic.setAttribute('aria-expanded', 'false');
}
magic.addEventListener('click', () => {
  magicMenu.hidden = !magicMenu.hidden;
  magic.setAttribute('aria-expanded', String(!magicMenu.hidden));
});
magicMenu.addEventListener('click', (event) => {
  const preset = event.target.closest('button[data-token]');
  if (!preset) return;
  const input = byId('tags');
  input.value = [input.value.trim(), preset.dataset.token].filter(Boolean).join(' ');
  closeMagicMenu();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
});
document.addEventListener('click', (event) => {
  if (!event.target.closest('.magic-control')) closeMagicMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !magicMenu.hidden) closeMagicMenu();
});
byId('show-tags').addEventListener('click', () => byId('tag-sheet').hidden ? showTags() : hideTags());
byId('close-tags').addEventListener('click', hideTags);
function resetTimer() {
  clearInterval(timer);
  const select = byId('timer');
  select.value = '0';
  select.parentElement.removeAttribute('data-active');
}

byId('timer').addEventListener('change', (event) => {
  clearInterval(timer);
  const seconds = Number(event.target.value);
  event.target.parentElement.toggleAttribute('data-active', seconds > 0);
  if (seconds) timer = setInterval(() => {
    if (feed.ended && current === feed.posts.length - 1) {
      resetTimer();
    } else {
      void advance(1);
    }
  }, seconds * 1000);
});
viewer.addEventListener('close', () => {
  endSwipe();
  if (!viewer.open) {
    resetTimer();
    hideTags();
    media.replaceChildren();
  }
});
viewer.addEventListener('keydown', (event) => {
  if (event.target instanceof HTMLVideoElement || event.target instanceof HTMLSelectElement) return;
  if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
    event.preventDefault();
    void advance(event.key === 'ArrowLeft' ? -1 : 1);
  }
});
function endSwipe() {
  swipe = null;
  media.classList.remove('dragging');
  media.style.removeProperty('--swipe-offset');
}

media.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || !event.isPrimary || event.target.closest('a')) return;
  if (event.pointerType === 'mouse' && event.target instanceof HTMLVideoElement) return;
  swipe = { id: event.pointerId, x: event.clientX, y: event.clientY };
  if (!(event.target instanceof HTMLVideoElement)) media.setPointerCapture(event.pointerId);
});
media.addEventListener('pointermove', (event) => {
  if (swipe?.id !== event.pointerId) return;
  const x = event.clientX - swipe.x;
  const y = event.clientY - swipe.y;
  if (Math.abs(x) <= Math.abs(y) || Math.abs(x) < 8) return;
  const atEdge = (x > 0 && current === 0) || (x < 0 && feed.ended && current === feed.posts.length - 1);
  media.classList.add('dragging');
  media.style.setProperty('--swipe-offset', (x * (atEdge ? .14 : .55)) + 'px');
});
media.addEventListener('pointercancel', endSwipe);
media.addEventListener('lostpointercapture', endSwipe);
media.addEventListener('pointerup', (event) => {
  if (swipe?.id !== event.pointerId) return;
  const x = event.clientX - swipe.x;
  const y = event.clientY - swipe.y;
  endSwipe();
  if (Math.abs(x) > 45 && Math.abs(x) > Math.abs(y) * 1.5) void advance(x < 0 ? 1 : -1);
  else if (y < -55 && Math.abs(y) > Math.abs(x) * 1.5) showTags();
});
window.addEventListener('hashchange', route);
applySpacing();
route();
