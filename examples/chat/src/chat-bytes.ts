export const pack = (data: Uint8Array): string => btoa(Array.from(data, (b) => String.fromCharCode(b)).join(""));
export const unpack = (text: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(text), (x) => x.charCodeAt(0));
