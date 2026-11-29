const MAX_SIDE = 2000;
const JPEG_QUALITY = 0.85;
const MAX_UPLOAD_BYTES = 6 * 1024 * 1024;

const TOO_BIG = "התמונה גדולה מדי. צלמו שוב או בחרו קובץ קטן יותר, או הדביקו את הרשימה כטקסט.";
const UNREADABLE = "לא הצלחנו לקרוא את התמונה. נסו לצלם שוב, או לשמור אותה כ-JPG, או להדביק את הרשימה כטקסט.";

/**
 * Shrinks any phone photo to a ~2000px JPEG before upload. iPhone photos (12-48MP, HEIC or JPEG with
 * EXIF rotation) are several MB, which is slow on mobile data and can exceed server limits.
 * If the browser cannot decode the file (HEIC outside Safari), the original is sent and the server converts it.
 */
export async function fileToPayload(file: File): Promise<{ base64: string; mediaType: string }> {
  const isHeic = /heic|heif/i.test(file.type) || /\.hei[cf]$/i.test(file.name);
  const decoded = await decode(file);
  if (decoded) {
    try {
      const blob = await drawToJpeg(decoded.source, decoded.width, decoded.height);
      if (blob && blob.size <= MAX_UPLOAD_BYTES) return { base64: await blobToBase64(blob), mediaType: "image/jpeg" };
    } finally {
      decoded.release();
    }
  }
  const limit = isHeic ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
  if (file.size > limit) throw new Error(isHeic ? TOO_BIG : UNREADABLE);
  return { base64: await blobToBase64(file), mediaType: file.type || (isHeic ? "image/heic" : "image/jpeg") };
}

interface Decoded {
  source: CanvasImageSource;
  width: number;
  height: number;
  release: () => void;
}

async function decode(file: File): Promise<Decoded | null> {
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
  } catch {
    // fall through to <img>
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
}

async function drawToJpeg(source: CanvasImageSource, width: number, height: number): Promise<Blob | null> {
  if (!width || !height) return null;
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || "").split(",")[1] || "");
    reader.onerror = () => reject(new Error(UNREADABLE));
    reader.readAsDataURL(blob);
  });
}
