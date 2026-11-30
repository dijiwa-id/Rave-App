import { z } from 'zod';

type NoDefault<T> = T extends z.ZodDefault<infer I> ? I : T;
export type PatchShape<S extends z.ZodRawShape> = { [K in keyof S]: z.ZodOptional<NoDefault<S[K]>> };

/**
 * Skema PATCH dari skema create: semua field opsional **tanpa** nilai default.
 *
 * Zod 4 menerapkan `.default()` juga di dalam `.partial()`/`.optional()` (Zod 3 tidak), sehingga
 * `body.partial()` pada PATCH akan mengisi field yang tidak dikirim dengan default-nya dan menimpa
 * data yang sudah ada. Pakai `patchOf(body)` sebagai ganti `body.partial()` untuk skema yang punya default.
 */
export function patchOf<S extends z.ZodRawShape>(schema: z.ZodObject<S>): z.ZodObject<PatchShape<S>> {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, v] of Object.entries(schema.shape as unknown as Record<string, z.ZodType>)) {
    shape[k] = v instanceof z.ZodDefault ? (v.removeDefault() as z.ZodType) : v;
  }
  return schema.extend(shape).partial() as unknown as z.ZodObject<PatchShape<S>>;
}
