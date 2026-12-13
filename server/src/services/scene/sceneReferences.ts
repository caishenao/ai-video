import { col } from '../../core/store.js';
import type { MediaAsset, SceneVersion } from '../../domain/types.js';

export function sceneEffectReferenceIds(version?: SceneVersion): string[] {
  if (!version?.reference_media_ids.length) return [];
  const effectReferenceIds = new Set(
    col<MediaAsset>('media_assets').all()
      .filter((media) => media.provenance?.params?.['role'] === 'scene_effect_reference')
      .map((media) => media.id),
  );
  return version.reference_media_ids
    .filter((id) => effectReferenceIds.has(id))
    .sort((first, second) => {
      const firstMedia = col<MediaAsset>('media_assets').get(first);
      const secondMedia = col<MediaAsset>('media_assets').get(second);
      return (secondMedia?.created_at ?? '').localeCompare(firstMedia?.created_at ?? '');
    });
}
