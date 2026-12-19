/**
 * State management module with IndexedDB persistence
 * Migrates from localStorage automatically on first load
 */

import { ImageStorage } from './storage.js';
import { dataUriToBlob, generateThumbnail, generateVideoPoster, compressFullImage, createBlobUrl, revokeBlobUrl } from './image-utils.js';
import { responseToMediaBlob } from './utils.js';

const LEGACY_STORAGE_KEY = 'ai-image-generator-images';
const FOLDERS_STORAGE_KEY = 'ai-image-generator-folders';
/** Read by the inline startup script in index.html to decide whether to show a skeleton grid. */
const IMAGE_COUNT_HINT_KEY = 'ai-image-generator-count';
const FALLBACK_ID_PREFIX = 'legacy';

/**
 * @typedef {Object} ImageData
 * @property {string} id - Unique identifier
 * @property {string} url - Image URL (thumbnail for display, use getFullImageUrl for full)
 * @property {string} [mediaType] - Media type (image or video)
 * @property {string} [sourceUrl] - Original media URL (used for videos)
 * @property {string} prompt - Generation prompt
 * @property {number} createdAt - Timestamp
 * @property {Object} [settings] - Generation settings
 * @property {string|null} [folderId] - Folder ID or null for uncategorized
 * @property {Object} [generation] - Generation metadata
 * @property {string} [generation.model] - Model used for generation
 * @property {number} [generation.cost] - Cost in USD
 * @property {string} [generation.provider] - Provider name
 */

/**
 * @typedef {Object} Folder
 * @property {string} id - Unique folder identifier
 * @property {string} name - Display name
 * @property {number} createdAt - Timestamp
 * @property {number} order - Sort order in sidebar
 */

const PHOTO_VISIBILITY_KEY = 'photo_visibility_mode';

const createFallbackId = () =>
    `${FALLBACK_ID_PREFIX}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const isHostedImageUrl = (url) => {
    if (typeof url !== 'string') return false;
    return url.startsWith('http://') || url.startsWith('https://') || url.startsWith('/');
};

const setLocalStorageItem = (key, value) => {
    try {
        localStorage.setItem(key, value);
    } catch (error) {
        console.error(`Failed to save ${key} to localStorage:`, error);
        throw error;
    }
};

const normalizeStoredImages = (stored) => {
    if (!Array.isArray(stored)) {
        return { images: [], didNormalize: true };
    }

    let didNormalize = false;
    const images = [];

    for (const raw of stored) {
        if (!raw || typeof raw !== 'object') {
            didNormalize = true;
            continue;
        }

        const url = typeof raw.url === 'string' ? raw.url : '';
        if (!url) {
            didNormalize = true;
            continue;
        }

        const id =
            typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : createFallbackId();
        if (id !== raw.id) {
            didNormalize = true;
        }

        const prompt = typeof raw.prompt === 'string' ? raw.prompt : '';
        if (prompt !== raw.prompt) {
            didNormalize = true;
        }

        const createdAt =
            typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
                ? raw.createdAt
                : Date.now();
        if (createdAt !== raw.createdAt) {
            didNormalize = true;
        }

        const settings =
            raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings)
                ? raw.settings
                : null;
        if (settings !== raw.settings) {
            didNormalize = true;
        }

        const folderId =
            typeof raw.folderId === 'string' && raw.folderId.trim().length > 0 ? raw.folderId : null;
        if (folderId !== raw.folderId) {
            didNormalize = true;
        }

        const generation =
            raw.generation && typeof raw.generation === 'object' && !Array.isArray(raw.generation)
                ? raw.generation
                : null;
        if (generation !== raw.generation) {
            didNormalize = true;
        }

        const mediaType = raw.mediaType === 'video' ? 'video' : 'image';
        if (raw.mediaType && raw.mediaType !== mediaType) {
            didNormalize = true;
        }

        const sourceUrl = typeof raw.sourceUrl === 'string' ? raw.sourceUrl : null;
        if (sourceUrl !== raw.sourceUrl) {
            didNormalize = true;
        }

        images.push({
            id,
            url,
            mediaType,
            sourceUrl,
            prompt,
            createdAt,
            settings,
            folderId,
            generation
        });
    }

    return { images, didNormalize };
};

/**
 * State class to manage images with IndexedDB storage
 */
class State {
    constructor() {
        /** @type {ImageData[]} */
        this.images = [];
        /** @type {Folder[]} */
        this.folders = [];
        /** @type {string|null} */
        this.selectedFolderId = null;
        /** @type {boolean} */
        this.editMode = false;
        /** @type {Set<string>} */
        this.selectedImageIds = new Set();
        this.listeners = new Set();
        /** @type {Map<string, string>} */
        this.blobUrls = new Map();
        /** @type {Map<string, Blob>} - Raw thumbnail blobs for lazy URL creation */
        this.thumbnailBlobs = new Map();
        this.thumbnailLoads = new Map();
        /** @type {ImageStorage|null} */
        this.storage = null;
        /** @type {boolean} */
        this.useFallback = false;
        /** @type {'all'|'folder-only'} - Cached photo visibility mode */
        this._photoVisibilityMode = null;

        // Ready promise for async initialization
        this.ready = this.init().finally(() => this.persistImageCountHint());
    }

    /**
     * Remember how many images this browser holds so the next page load can
     * paint a skeleton grid instead of flashing the first-run empty state.
     */
    persistImageCountHint() {
        try {
            localStorage.setItem(IMAGE_COUNT_HINT_KEY, String(this.images.length));
        } catch { /* The hint is an optimisation only. */ }
    }

    /**
     * Initialize storage (IndexedDB with localStorage fallback)
     */
    async init() {
        if (!ImageStorage.isSupported()) {
            console.warn('IndexedDB not supported, using localStorage fallback');
            this.useFallback = true;
            this.loadFromLocalStorage();
            return;
        }

        try {
            this.storage = new ImageStorage();
            await this.storage.ready;

            // Check for legacy localStorage data to migrate
            const legacyData = localStorage.getItem(LEGACY_STORAGE_KEY);
            if (legacyData) {
                await this.migrateFromLocalStorage(legacyData);
            }

            await this.loadFromIndexedDB();
            await this.loadFoldersFromIndexedDB();
        } catch (error) {
            console.error('IndexedDB init failed, using localStorage fallback:', error);
            this.useFallback = true;
            this.loadFromLocalStorage();
        }
    }

    /**
     * Migrate images from localStorage to IndexedDB
     * @param {string} legacyJson
     */
    async migrateFromLocalStorage(legacyJson) {
        try {
            const legacyImages = JSON.parse(legacyJson);
            if (!Array.isArray(legacyImages) || legacyImages.length === 0) {
                localStorage.removeItem(LEGACY_STORAGE_KEY);
                return;
            }

            console.log(`Migrating ${legacyImages.length} images from localStorage...`);

            const remainingLegacyImages = [];
            for (const img of legacyImages) {
                if (!img?.url || !img.url.startsWith('data:')) {
                    remainingLegacyImages.push(img);
                    continue;
                }

                try {
                    let fullBlob = dataUriToBlob(img.url);
                    fullBlob = await compressFullImage(fullBlob);
                    const thumbnailBlob = await generateThumbnail(fullBlob);

                    await this.storage.saveImage(
                        {
                            id: img.id,
                            prompt: img.prompt,
                            createdAt: img.createdAt,
                            settings: img.settings
                        },
                        fullBlob,
                        thumbnailBlob
                    );
                } catch (err) {
                    console.error(`Failed to migrate image ${img.id}:`, err);
                    remainingLegacyImages.push(img);
                }
            }

            if (remainingLegacyImages.length === 0) {
                localStorage.removeItem(LEGACY_STORAGE_KEY);
                console.log('Migration complete');
            } else {
                localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(remainingLegacyImages));
                console.warn(`Migration incomplete: kept ${remainingLegacyImages.length} images in localStorage.`);
            }
        } catch (error) {
            console.error('Migration failed:', error);
        }
    }

    /**
     * Load images from IndexedDB
     */
    async loadFromIndexedDB() {
        const images = await this.storage.getAllImages();

        this.images = images.map(img => {
            const mediaType = img.mediaType === 'video' ? 'video' : 'image';
            const sourceUrl = typeof img.sourceUrl === 'string' ? img.sourceUrl : null;

            // Store raw thumbnail blob for lazy URL creation instead of
            // eagerly calling createBlobUrl for every image on startup.
            if (img.thumbnailBlob) {
                this.thumbnailBlobs.set(img.id, img.thumbnailBlob);
            }

            // Videos use sourceUrl; images get a blank URL until lazily resolved
            const displayUrl = mediaType === 'video' ? sourceUrl || '' : '';

            return {
                id: img.id,
                url: displayUrl,
                mediaType,
                sourceUrl,
                prompt: img.prompt,
                createdAt: img.createdAt,
                settings: img.settings,
                folderId: img.folderId || null,
                generation: img.generation || null
            };
        });
    }

    /**
     * Lazily materialise and return a thumbnail blob URL for an image.
     * The blob URL is created on first call and cached for subsequent calls.
     * @param {string} id - Image ID
     * @returns {string|null} Thumbnail blob URL, or null if unavailable
     */
    getThumbnailUrl(id) {
        // Return cached blob URL if already created
        const existing = this.blobUrls.get(`${id}-thumb`);
        if (existing) return existing;

        // Create blob URL on demand from stored raw blob
        const blob = this.thumbnailBlobs.get(id);
        if (!blob) return null;

        const url = createBlobUrl(blob);
        this.blobUrls.set(`${id}-thumb`, url);
        return url;
    }

    async loadThumbnailUrl(id) {
        const cached = this.getThumbnailUrl(id);
        if (cached) return cached;
        if (this.useFallback) return this.getImage(id)?.url || null;
        if (!this.thumbnailLoads.has(id)) {
            const pending = this.storage.getThumbnailBlob(id).then(blob => {
                if (!blob || !this.getImage(id)) return null;
                this.thumbnailBlobs.set(id, blob);
                return this.getThumbnailUrl(id);
            }).finally(() => this.thumbnailLoads.delete(id));
            this.thumbnailLoads.set(id, pending);
        }
        return this.thumbnailLoads.get(id);
    }

    async getVideoPreviewUrl(id) {
        const key = `${id}-preview`;
        if (this.blobUrls.has(key)) return this.blobUrls.get(key);
        const image = this.getImage(id);
        if (!image) return null;
        if (this.useFallback) return image.url;
        const blob = await this.storage.getFullImageBlob(id);
        if (!this.getImage(id)) return null;
        if (!blob) return image.sourceUrl || image.url;
        // Another card may have requested the same video while the read was pending.
        if (!this.blobUrls.has(key)) this.blobUrls.set(key, createBlobUrl(blob));
        return this.blobUrls.get(key);
    }

    releaseVideoPreview(id) {
        const key = `${id}-preview`;
        revokeBlobUrl(this.blobUrls.get(key));
        this.blobUrls.delete(key);
    }

    /**
     * Load folders from IndexedDB
     */
    async loadFoldersFromIndexedDB() {
        if (this.useFallback || !this.storage) {
            // Fallback: load from localStorage
            try {
                const stored = localStorage.getItem(FOLDERS_STORAGE_KEY);
                if (stored) {
                    this.folders = JSON.parse(stored);
                }
            } catch (error) {
                console.error('Failed to load folders from localStorage:', error);
                this.folders = [];
            }
            return;
        }

        try {
            this.folders = await this.storage.getAllFolders();
        } catch (error) {
            console.error('Failed to load folders:', error);
            this.folders = [];
        }
    }

    /**
     * Load images from localStorage (fallback)
     */
    loadFromLocalStorage() {
        try {
            const stored = localStorage.getItem(LEGACY_STORAGE_KEY);
            if (stored) {
                const parsed = JSON.parse(stored);
                const { images, didNormalize } = normalizeStoredImages(parsed);
                this.images = images;
                if (didNormalize) {
                    this.saveToLocalStorage();
                }
            }
        } catch (error) {
            console.error('Failed to load from localStorage:', error);
            this.images = [];
        }
    }

    /**
     * Save to localStorage (fallback mode only)
     */
    saveToLocalStorage() {
        try {
            localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify(this.images));
            return true;
        } catch (error) {
            console.error('Failed to save to localStorage:', error);
            return false;
        }
    }

    /**
     * Get all images
     * @returns {ImageData[]}
     */
    getImages() {
        return [...this.images];
    }

    /**
     * Get total image count without cloning image data
     * @returns {number}
     */
    getImageCount() {
        return this.images.length;
    }

    /**
     * Add a new image (prepend to start)
     * @param {Object} imageData - Image data with url (data URI)
     */
    async addImage(imageData) {
        await this.ready;

        const mediaType = imageData.mediaType === 'video' ? 'video' : 'image';
        const isDataImage = typeof imageData.url === 'string' && imageData.url.startsWith('data:image/');
        const isHostedImage = !isDataImage && mediaType !== 'video' && isHostedImageUrl(imageData.url);
        const isVideo = mediaType === 'video';

        if (this.useFallback) {
            // Fallback: store directly in localStorage
            const entry = {
                ...imageData,
                mediaType,
                sourceUrl: imageData.sourceUrl || (isVideo ? imageData.url : null)
            };
            this.images.unshift(entry);
            const persisted = this.saveToLocalStorage();
            this.notifyListeners('add', entry);
            return { image: entry, persisted };
        }

        try {
            if (isVideo) {
                const metadata = {
                    id: imageData.id,
                    prompt: imageData.prompt,
                    createdAt: imageData.createdAt,
                    settings: imageData.settings,
                    folderId: imageData.folderId || null,
                    generation: imageData.generation || null,
                    mediaType,
                    sourceUrl: imageData.sourceUrl || imageData.url,
                };

                let videoBlob = null;
                let posterBlob = null;
                let persistenceError = null;
                try {
                    const response = await fetch(imageData.url, { signal: AbortSignal.timeout(60000) });
                    const estimate = await this.storage.getStorageEstimate();
                    const available = estimate.quota ? Math.max(0, estimate.quota - estimate.used) : Infinity;
                    const declaredSize = Number(response.headers.get('content-length')) || 0;
                    if (declaredSize > available) throw new Error('Not enough browser storage for this video.');
                    videoBlob = await responseToMediaBlob(response);
                    if (videoBlob.size > available) throw new Error('Not enough browser storage for this video.');
                    posterBlob = await generateVideoPoster(videoBlob);
                    await this.storage.saveImage(metadata, videoBlob, posterBlob);
                } catch (error) {
                    persistenceError = error;
                    videoBlob = null;
                    // Retain a remote fallback, but report that the file was not saved.
                    await this.storage.saveImage(metadata, null, posterBlob);
                }

                const inMemoryVideo = {
                    ...metadata,
                    url: metadata.sourceUrl || ''
                };

                this.images.unshift(inMemoryVideo);
                this.notifyListeners('add', inMemoryVideo);
                return { image: inMemoryVideo, persisted: !persistenceError, error: persistenceError };
            }

            let fullBlob;
            if (isHostedImage) {
                // Fetch hosted image URL (e.g., from Fal CDN) and convert to blob
                // Bounded so one stalled CDN request cannot hold up the save queue;
                // long enough for an 8K image over a phone connection.
                const imgResponse = await fetch(imageData.url, { signal: AbortSignal.timeout(120000) });
                if (!imgResponse.ok) throw new Error(`Failed to fetch image: ${imgResponse.status}`);
                fullBlob = await imgResponse.blob();
            } else {
                const dataUri = imageData.url;
                fullBlob = dataUriToBlob(dataUri);
            }
            // Compress PNG → WebP/JPEG (typically 5-10x smaller)
            let keepOriginal = false;
            try { keepOriginal = localStorage.getItem('image-storage-quality') === 'original'; } catch {}
            if (!keepOriginal) fullBlob = await compressFullImage(fullBlob);
            const thumbnailBlob = await generateThumbnail(fullBlob);

            const metadata = {
                id: imageData.id,
                prompt: imageData.prompt,
                createdAt: imageData.createdAt,
                settings: imageData.settings,
                folderId: imageData.folderId || null,
                generation: imageData.generation || null,
                mediaType,
                sourceUrl: imageData.sourceUrl || (isHostedImage ? imageData.url : null),
            };

            await this.storage.saveImage(metadata, fullBlob, thumbnailBlob);

            // Create thumbnail URL for display
            const thumbnailUrl = createBlobUrl(thumbnailBlob);
            this.blobUrls.set(`${metadata.id}-thumb`, thumbnailUrl);

            const inMemoryImage = {
                ...metadata,
                url: thumbnailUrl
            };

            this.images.unshift(inMemoryImage);
            this.notifyListeners('add', inMemoryImage);
            return { image: inMemoryImage, persisted: true };
        } catch (error) {
            console.error('Failed to add image:', error);
            // Fallback: try to store the original data URI
            const entry = {
                ...imageData,
                mediaType,
                sourceUrl: imageData.sourceUrl || (isVideo ? imageData.url : null)
            };
            this.images.unshift(entry);
            this.notifyListeners('add', entry);
            return { image: entry, persisted: false, error };
        }
    }

    /**
     * Get full resolution image URL (for lightbox)
     * @param {string} id - Image ID
     * @returns {Promise<string|null>}
     */
    async getFullImageUrl(id) {
        await this.ready;

        if (this.useFallback) {
            // In fallback mode, url is already the full image
            const image = this.images.find(img => img.id === id);
            return image ? image.url : null;
        }

        const image = this.images.find(img => img.id === id);

        // Check if we already have a blob URL for this full image
        const existingUrl = this.blobUrls.get(`${id}-full`);
        if (existingUrl) {
            return existingUrl;
        }

        try {
            const blob = await this.storage.getFullImageBlob(id);
            if (!blob) return image?.sourceUrl || image?.url || null;

            // A concurrent call may have created the URL while this read was
            // pending; reuse it so the one on screen stays tracked for revoking.
            const concurrentUrl = this.blobUrls.get(`${id}-full`);
            if (concurrentUrl) return concurrentUrl;

            const url = createBlobUrl(blob);
            this.blobUrls.set(`${id}-full`, url);
            return url;
        } catch (error) {
            console.error('Failed to get full image:', error);
            return null;
        }
    }

    /**
     * Revoke full-resolution blob URL to free memory (call when lightbox closes)
     * @param {string} id - Image ID
     * @param {string|null} expectedUrl - When provided, only revoke this exact URL
     */
    revokeFullImageUrl(id, expectedUrl = null) {
        const fullUrl = this.blobUrls.get(`${id}-full`);
        if (fullUrl && (!expectedUrl || fullUrl === expectedUrl)) {
            revokeBlobUrl(fullUrl);
            this.blobUrls.delete(`${id}-full`);
        }
    }

    /**
     * Revoke all cached full-resolution blob URLs (memory cleanup)
     */
    revokeAllFullImageUrls() {
        for (const [key, url] of this.blobUrls.entries()) {
            if (key.endsWith('-full')) {
                revokeBlobUrl(url);
                this.blobUrls.delete(key);
            }
        }
    }

    /**
     * Remove an image by ID
     * @param {string} id
     */
    async removeImage(id) {
        await this.ready;

        const index = this.images.findIndex(img => img.id === id);
        if (index === -1) return;

        const removed = this.images[index];

        if (this.useFallback) {
            this.images.splice(index, 1);
            this.saveToLocalStorage();
        } else {
            try {
                await this.storage.deleteImage(id);
                this.images.splice(index, 1);
            } catch (error) {
                console.error('Failed to delete from IndexedDB:', error);
                throw error;
            }
        }

        // Revoke blob URLs and clean up raw blob reference
        const thumbUrl = this.blobUrls.get(`${id}-thumb`);
        const fullUrl = this.blobUrls.get(`${id}-full`);
        if (thumbUrl) {
            revokeBlobUrl(thumbUrl);
            this.blobUrls.delete(`${id}-thumb`);
        }
        if (fullUrl) {
            revokeBlobUrl(fullUrl);
            this.blobUrls.delete(`${id}-full`);
        }
        this.thumbnailBlobs.delete(id);
        revokeBlobUrl(this.blobUrls.get(`${id}-preview`));
        this.blobUrls.delete(`${id}-preview`);

        this.notifyListeners('remove', removed);
    }

    /**
     * Get image by ID
     * @param {string} id
     * @returns {ImageData|undefined}
     */
    getImage(id) {
        return this.images.find(img => img.id === id);
    }

    /**
     * Clear all images
     */
    async clearAll() {
        await this.ready;

        // Revoke all blob URLs and clear raw blobs
        this.blobUrls.forEach((url) => revokeBlobUrl(url));
        this.blobUrls.clear();
        this.thumbnailBlobs.clear();

        this.images = [];

        if (this.useFallback) {
            localStorage.removeItem(LEGACY_STORAGE_KEY);
        } else {
            try {
                await this.storage.clear();
            } catch (error) {
                console.error('Failed to clear IndexedDB:', error);
            }
        }

        this.notifyListeners('clear', null);
    }

    /**
     * Get storage estimate
     * @returns {Promise<{used: number, quota: number}>}
     */
    async getStorageEstimate() {
        if (this.useFallback || !this.storage) {
            return { used: 0, quota: 0 };
        }
        return this.storage.getStorageEstimate();
    }

    // ========== Folder Management ==========

    /**
     * Get all folders
     * @returns {Folder[]}
     */
    getFolders() {
        return [...this.folders];
    }

    /**
     * Get folder by ID
     * @param {string} id
     * @returns {Folder|undefined}
     */
    getFolder(id) {
        return this.folders.find(f => f.id === id);
    }

    /**
     * Add a new folder
     * @param {string} name - Folder name
     * @returns {Promise<Folder>}
     */
    async addFolder(name) {
        await this.ready;

        const folder = {
            id: `folder-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            name: name.trim(),
            createdAt: Date.now(),
            order: this.folders.length
        };

        if (!this.useFallback && this.storage) {
            await this.storage.saveFolder(folder);
        } else {
            // Fallback: save to localStorage
            const folders = [...this.folders, folder];
            setLocalStorageItem(FOLDERS_STORAGE_KEY, JSON.stringify(folders));
        }

        this.folders.push(folder);
        this.notifyListeners('folder-add', folder);
        return folder;
    }

    /**
     * Rename a folder
     * @param {string} id - Folder ID
     * @param {string} newName - New folder name
     */
    async renameFolder(id, newName) {
        await this.ready;

        const folder = this.folders.find(f => f.id === id);
        if (!folder) throw new Error(`Folder ${id} not found`);

        const trimmedName = newName.trim();

        if (!this.useFallback && this.storage) {
            await this.storage.updateFolder(id, { name: trimmedName });
            folder.name = trimmedName;
        } else {
            const nextFolders = this.folders.map(item =>
                item.id === id ? { ...item, name: trimmedName } : item
            );
            setLocalStorageItem(FOLDERS_STORAGE_KEY, JSON.stringify(nextFolders));
            this.folders = nextFolders;
        }

        this.notifyListeners('folder-rename', this.getFolder(id));
    }

    /**
     * Delete a folder (moves images to uncategorized)
     * @param {string} id - Folder ID
     */
    async deleteFolder(id) {
        await this.ready;

        const index = this.folders.findIndex(f => f.id === id);
        if (index === -1) throw new Error(`Folder ${id} not found`);

        // Move all images in this folder to uncategorized
        const imagesToMove = this.images.filter(img => img.folderId === id);
        if (imagesToMove.length > 0) {
            await this.moveImagesToFolder(imagesToMove.map(img => img.id), null);
        }

        const nextFolders = this.folders.filter(folder => folder.id !== id);

        if (!this.useFallback && this.storage) {
            await this.storage.deleteFolder(id);
            this.folders = nextFolders;
        } else {
            setLocalStorageItem(FOLDERS_STORAGE_KEY, JSON.stringify(nextFolders));
            this.folders = nextFolders;
        }

        // Reset selected folder if the deleted folder was selected
        if (this.selectedFolderId === id) {
            this.selectedFolderId = null;
        }

        this.notifyListeners('folder-delete', { id });
    }

    /**
     * Get image count for a folder
     * @param {string|null} folderId - Folder ID or null for uncategorized
     * @returns {number}
     */
    getImageCountForFolder(folderId) {
        if (folderId === null) {
            // Uncategorized photos (no folder assigned)
            return this.images.filter(img => !img.folderId).length;
        }
        return this.images.filter(img => img.folderId === folderId).length;
    }

    // ========== Image-Folder Assignment ==========

    /**
     * Move images to a folder
     * @param {string[]} imageIds - Image IDs to move
     * @param {string|null} folderId - Destination folder ID or null for uncategorized
     */
    async moveImagesToFolder(imageIds, folderId) {
        await this.ready;

        // Update in-memory images
        for (const id of imageIds) {
            const image = this.images.find(img => img.id === id);
            if (image) {
                image.folderId = folderId;
            }
        }

        // Update in storage
        if (!this.useFallback && this.storage) {
            await this.storage.updateImagesMetadata(imageIds, { folderId });
        } else {
            this.saveToLocalStorage();
        }

        this.notifyListeners('images-moved', { imageIds, folderId });
    }

    // ========== Folder Selection & Filtering ==========

    /**
     * Set the currently selected folder for filtering
     * @param {string|null} folderId - Folder ID or null for "All Photos"
     */
    setSelectedFolder(folderId) {
        this.selectedFolderId = folderId;
        this.notifyListeners('folder-selected', { folderId });
    }

    /**
     * Get the photo visibility mode setting (cached in memory)
     * @returns {'all'|'folder-only'}
     */
    getPhotoVisibilityMode() {
        // Return cached value if available
        if (this._photoVisibilityMode !== null) {
            return this._photoVisibilityMode;
        }
        // Load from localStorage once and cache
        this._photoVisibilityMode = localStorage.getItem(PHOTO_VISIBILITY_KEY) || 'all';
        return this._photoVisibilityMode;
    }

    /**
     * Set the photo visibility mode setting
     * @param {'all'|'folder-only'} mode
     */
    setPhotoVisibilityMode(mode) {
        setLocalStorageItem(PHOTO_VISIBILITY_KEY, mode);
        this._photoVisibilityMode = mode;
        this.notifyListeners('settings-changed', { photoVisibility: mode });
    }

    /**
     * Get filtered images based on selected folder and visibility settings
     * @returns {ImageData[]}
     */
    getFilteredImages() {
        const visibilityMode = this.getPhotoVisibilityMode();
        const selectedFolder = this.selectedFolderId;

        if (selectedFolder === null) {
            // "All Photos" selected
            if (visibilityMode === 'all') {
                return [...this.images];
            } else {
                // folder-only: show only uncategorized images
                return this.images.filter(img => !img.folderId);
            }
        } else {
            // Specific folder selected
            return this.images.filter(img => img.folderId === selectedFolder);
        }
    }

    // ========== Edit Mode (Multi-Select) ==========

    /**
     * Enable or disable edit mode
     * @param {boolean} enabled
     */
    setEditMode(enabled) {
        this.editMode = enabled;
        if (!enabled) {
            this.selectedImageIds.clear();
        }
        this.notifyListeners('edit-mode-changed', { enabled });
    }

    /**
     * Toggle image selection in edit mode
     * @param {string} imageId
     */
    toggleImageSelection(imageId) {
        if (this.selectedImageIds.has(imageId)) {
            this.selectedImageIds.delete(imageId);
        } else {
            this.selectedImageIds.add(imageId);
        }
        this.notifyListeners('selection-changed', { selectedIds: [...this.selectedImageIds] });
    }

    /**
     * Select all visible images
     */
    selectAllImages() {
        const visibleImages = this.getFilteredImages();
        visibleImages.forEach(img => this.selectedImageIds.add(img.id));
        this.notifyListeners('selection-changed', { selectedIds: [...this.selectedImageIds] });
    }

    /**
     * Clear all selections
     */
    clearSelection() {
        this.selectedImageIds.clear();
        this.notifyListeners('selection-changed', { selectedIds: [] });
    }

    /**
     * Get selected image IDs
     * @returns {string[]}
     */
    getSelectedImageIds() {
        return [...this.selectedImageIds];
    }

    /**
     * Subscribe to state changes
     * @param {Function} listener
     * @returns {Function} Unsubscribe function
     */
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }

    /**
     * Notify all listeners of state change
     * @param {string} action - Type of action
     * @param {ImageData|null} data - Related data
     */
    notifyListeners(action, data) {
        if (action === 'add' || action === 'remove' || action === 'clear') {
            this.persistImageCountHint();
        }
        this.listeners.forEach(listener => {
            try {
                listener(action, data);
            } catch (error) {
                console.error('State listener failed:', error);
            }
        });
    }
}

// Export singleton instance
export const state = new State();
