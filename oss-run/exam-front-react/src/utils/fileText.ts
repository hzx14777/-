/**
 * 跨平台文件文本读取（兼容旧版 iOS WKWebView / 旧版鸿蒙 ArkWeb）：
 * 优先使用 File.text()，不可用时回退 FileReader.readAsText（并剥离 UTF-8 BOM）。
 */
export async function readFileText(file: File): Promise<string> {
  let raw: string;
  if (file && typeof (file as Blob).text === 'function') {
    raw = await file.text();
  } else {
    raw = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error || new Error('文件读取失败'));
      reader.readAsText(file, 'utf-8');
    });
  }
  return raw.replace(/^\uFEFF/, '');
}
