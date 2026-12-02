export const STORAGE = Symbol('Storage');
export interface PresignedPut { uploadUrl: string; headers: Record<string, string>; expiresAt: Date }
export interface Storage {
  presignPut(key: string, contentType: string, sizeBytes: number, ttlSec: number): Promise<PresignedPut>;
  presignGet(key: string, ttlSec?: number): Promise<string>;
}
