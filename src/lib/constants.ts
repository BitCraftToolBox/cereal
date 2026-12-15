import {createAssetResolver, DEFAULT_ASSET_BASE} from "@bctb/ui";

/** Sprite URLs for `spriteFields` paths. `VITE_SPRITE_CDN_BASE` is the asset CDN root, without `/sprites`, as in brico. */
export const assets = createAssetResolver({base: import.meta.env.VITE_SPRITE_CDN_BASE ?? DEFAULT_ASSET_BASE});

/** Base URL for game data. */
export const DATA_CDN_BASE = import.meta.env.VITE_DATA_CDN_BASE ?? "https://cereal-data.brico.app";