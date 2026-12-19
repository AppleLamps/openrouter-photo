/**
 * Image processing utilities for storage optimization
 */

/**
 * Convert a data URI to a Blob (saves ~33% space vs base64)
 * Handles both base64 ("data:image/png;base64,...") and plain/percent-encoded
 * ("data:image/svg+xml;utf8,<svg...") payloads.
 * @param {string} dataUri
 * @returns {Blob}
 */
export function dataUriToBlob(dataUri) {
    const commaIndex = dataUri.indexOf(',');
    const header = dataUri.slice(0, commaIndex);
    const payload = dataUri.slice(commaIndex + 1);
    const mimeMatch = header.match(/^data:([^;,]+)/i);
    const mime = mimeMatch ? mimeMatch[1] : 'image/png';

    if (!/;base64$/i.test(header)) {
        return new Blob([decodeURIComponent(payload)], { type: mime });
    }

    const binary = atob(payload);
    const array = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        array[i] = binary.charCodeAt(i);
    }
    return new Blob([array], { type: mime });
}

/**
 * Create a blob URL for display
 * @param {Blob} blob
 * @returns {string}
 */
export function createBlobUrl(blob) {
    return URL.createObjectURL(blob);
}

/**
 * Revoke a blob URL to free memory
 * @param {string} url
 */
export function revokeBlobUrl(url) {
    if (url && url.startsWith('blob:')) {
        URL.revokeObjectURL(url);
    }
}

/** Capture a small local poster; unsupported codecs do not prevent video storage. */
export function generateVideoPoster(blob) {
    return new Promise(resolve => {
        const video = document.createElement('video');
        const url = URL.createObjectURL(blob);
        let settled = false;
        const finish = poster => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            video.onloadeddata = video.onerror = null;
            video.removeAttribute('src');
            video.load();
            URL.revokeObjectURL(url);
            resolve(poster);
        };
        const timer = setTimeout(() => finish(null), 8000);
        video.muted = true;
        video.playsInline = true;
        video.onloadeddata = () => {
            try {
                const canvas = document.createElement('canvas');
                const scale = Math.min(1, 512 / Math.max(video.videoWidth, video.videoHeight));
                canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
                canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
                canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
                canvas.toBlob(finish, 'image/webp', 0.85);
            } catch { finish(null); }
        };
        video.onerror = () => finish(null);
        video.src = url;
    });
}

/**
 * Whether any pixel drawn on the canvas is not fully opaque. Used before a
 * JPEG fallback, which would paint transparent areas black (Safari has no
 * canvas WebP encoder, so it always takes that fallback).
 * @param {CanvasRenderingContext2D} ctx
 * @param {number} width
 * @param {number} height
 * @returns {boolean}
 */
function canvasHasTransparency(ctx, width, height) {
    try {
        const { data } = ctx.getImageData(0, 0, width, height);
        for (let i = 3; i < data.length; i += 4) {
            if (data[i] < 255) return true;
        }
        return false;
    } catch {
        // Unreadable pixels: assume alpha so we never flatten it to black.
        return true;
    }
}

/**
 * Draw an image onto a new canvas of the given size. Returns null when the
 * browser cannot: Safari on iPhone and iPad gives no 2D context for canvases
 * over 16,777,216 px (a 4K-wide or 8K image), and other engines can throw
 * when memory runs out. Callers fall back instead of hanging.
 * @param {HTMLImageElement} img
 * @param {number} width
 * @param {number} height
 * @returns {{ canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D } | null}
 */
function drawToCanvas(img, width, height) {
    try {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            releaseCanvas(canvas);
            return null;
        }
        ctx.drawImage(img, 0, 0, width, height);
        return { canvas, ctx };
    } catch {
        return null;
    }
}

/**
 * Free a canvas's backing store now. Safari caps total canvas memory and only
 * reclaims it on garbage collection, so saving several large images in a row
 * can otherwise exhaust it.
 * @param {HTMLCanvasElement} canvas
 */
function releaseCanvas(canvas) {
    canvas.width = 0;
    canvas.height = 0;
}

/**
 * Generate a thumbnail from an image blob
 * @param {Blob} imageBlob - Original image
 * @param {number} maxSize - Max dimension (default 512 for good gallery quality)
 * @returns {Promise<Blob>}
 */
export async function generateThumbnail(imageBlob, maxSize = 512) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(imageBlob);

        img.onload = () => {
            URL.revokeObjectURL(url);

            // Calculate scaled dimensions maintaining aspect ratio
            let { width, height } = img;
            if (width > height) {
                if (width > maxSize) {
                    height = Math.round((height * maxSize) / width);
                    width = maxSize;
                }
            } else {
                if (height > maxSize) {
                    width = Math.round((width * maxSize) / height);
                    height = maxSize;
                }
            }

            const drawn = drawToCanvas(img, width, height);
            if (!drawn) {
                reject(new Error('Could not draw image for thumbnail generation'));
                return;
            }
            const { canvas, ctx } = drawn;
            const finish = (blob) => {
                releaseCanvas(canvas);
                resolve(blob);
            };

            // Use WebP for better compression, fallback to JPEG
            canvas.toBlob(
                (blob) => {
                    // Browsers without a WebP encoder return a PNG instead of null.
                    if (blob && blob.type === 'image/webp') {
                        finish(blob);
                    } else if (blob && canvasHasTransparency(ctx, width, height)) {
                        // Keep the browser's PNG so transparency survives.
                        finish(blob);
                    } else {
                        // Fallback to JPEG if WebP not supported
                        canvas.toBlob(
                            (jpegBlob) => finish(jpegBlob || imageBlob),
                            'image/jpeg',
                            0.92
                        );
                    }
                },
                'image/webp',
                0.92
            );
        };

        img.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error('Failed to load image for thumbnail generation'));
        };

        img.src = url;
    });
}

/**
 * Compress a full-resolution image blob by re-encoding as WebP/JPEG.
 * Keeps original dimensions — only changes format from PNG to a lossy codec.
 * @param {Blob} imageBlob - Original image (typically PNG from API)
 * @param {number} quality - Compression quality 0-1 (default 0.92)
 * @returns {Promise<Blob>} Compressed blob (WebP preferred, JPEG fallback)
 */
export async function compressFullImage(imageBlob, quality = 0.92) {
    // Skip if already a lossy format and small (< 500KB)
    if (imageBlob.size < 500 * 1024 && imageBlob.type !== 'image/png') {
        return imageBlob;
    }

    return new Promise((resolve, reject) => {
        const img = new Image();
        const url = URL.createObjectURL(imageBlob);

        img.onload = () => {
            URL.revokeObjectURL(url);

            const drawn = drawToCanvas(img, img.width, img.height);
            if (!drawn) {
                // Too large for this browser's canvas (e.g. 8K on iPhone): store as-is.
                resolve(imageBlob);
                return;
            }
            const { canvas, ctx } = drawn;
            const { width, height } = canvas;
            const finish = (blob) => {
                releaseCanvas(canvas);
                resolve(blob);
            };

            // Try WebP first, fallback to JPEG
            canvas.toBlob(
                (webpBlob) => {
                    if (webpBlob && webpBlob.type === 'image/webp' && webpBlob.size < imageBlob.size) {
                        finish(webpBlob);
                    } else if (canvasHasTransparency(ctx, width, height)) {
                        // JPEG would flatten alpha to black (Safari has no WebP
                        // encoder, and WebP can also lose on size), so keep the original.
                        finish(imageBlob);
                    } else {
                        canvas.toBlob(
                            (jpegBlob) => {
                                // Keep the original when it is already smaller.
                                finish(jpegBlob && jpegBlob.size < imageBlob.size ? jpegBlob : imageBlob);
                            },
                            'image/jpeg',
                            quality
                        );
                    }
                },
                'image/webp',
                quality
            );
        };

        img.onerror = () => {
            URL.revokeObjectURL(url);
            // On error, return original uncompressed
            resolve(imageBlob);
        };

        img.src = url;
    });
}

/**
 * Format bytes to human-readable string
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}
