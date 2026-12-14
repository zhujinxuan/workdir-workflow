import { z } from "zod";

const windowsGuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const linuxUuid = /^[0-9a-f]+(?:-[0-9a-f]+)*$/i;
const host = z.string().min(1);

const VolumeIdentifierSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("windows-volume-guid"), id: z.string().regex(windowsGuid) }).strict(),
  // Linux filesystems also expose identifiers such as FAT XXXX-XXXX and NTFS serials.
  z.object({ kind: z.literal("linux-filesystem-uuid"), id: z.string().regex(linuxUuid) }).strict(),
]);

export type VolumeIdentifier = z.infer<typeof VolumeIdentifierSchema>;

export const VolumeBindingSchema = z.object({ host, volume: VolumeIdentifierSchema }).strict();
export type VolumeBinding = z.infer<typeof VolumeBindingSchema>;

export const VolumeBlobLocationSchema = VolumeBindingSchema.extend({
  kind: z.literal("volume"),
  path: z.string(),
}).strict();
export type VolumeBlobLocation = z.infer<typeof VolumeBlobLocationSchema>;
