import {useLocation, useSearchParams} from "@solidjs/router";
import {Accessor, createContext, createEffect, createMemo, createResource, createSignal, ParentComponent, Resource, untrack, useContext,} from "solid-js";
import {formatCraftingRecipeName} from "@bctb/model";
import {isStaticTable} from "@bctb/static-data/tables";
import {DATA_CDN_BASE} from "./constants";
import {type ObjectHistory, type ObjectHistoryEntry, type TableHistory, type TableHistoryEntry} from "./diff";
import {
    type AlgebraicType,
    buildTypeIndexMap,
    type DefManifest,
    type ForeignKeyMapping,
    getColumnTypeElement,
    type SearchIndex,
    type SpacetimeDBSchema,
    type TableMeta,
    type VersionEntry,
    withViewTables,
} from "./schema";
import {type DerivedSchema, deriveMergedSchema, type TableOrigin} from "./schemaDerive";

/**
 * Runtime table metadata handed to components. The manifest is now slim, so structural fields
 * (`columns`, `enumValues`) are reconstructed from the schema via `schemaDerive.ts` and merged
 * with the manifest's row-derived fields here. The shape stays stable for downstream components.
 */
export interface ResolvedTableMeta {
    name: string;
    primaryKey?: string;
    displayField?: string;
    rowCount: number;
    /** Table access per the schema (or manifest). Says nothing about whether rows were dumped. */
    isPublic: boolean;
    /** True when dumped rows exist and can be fetched (static, public, in the manifest). */
    hasRows: boolean;
    spriteFields: string[];
    /** Top-level columns, in schema declaration order (schema-derived). */
    columns: string[];
    /** Column path → resolved enum variant values (schema-derived). */
    enumValues: Record<string, string[]>;
    /** Which module schema(s) declare the table: region only, global only, or both. */
    origin: TableOrigin;
    /**
     * Only for `origin === "both"` when the region and global declarations disagree. The region
     * declaration is what's displayed. Absent when identical.
     */
    schemaMismatches?: string[];
}

export interface TableIndex {
    name: string;
    meta: ResolvedTableMeta;
}

export interface DataStore {
    tableIndex: Resource<TableIndex[]>;
    /**
     * Version-explicit row fetch. Prefer this from `createResource` fetchers whose source key
     * already captured a version (`s.tag`): it guarantees rows + display names are cached under
     * the *intended* version, instead of whatever `tagSignal()` transiently is when the (async)
     * fetcher runs. Same rationale as the schema-identity `idxMaps` keying below.
     */
    fetchTableFor: (ver: string, name: string) => Promise<Record<string, unknown>[]>;
    getTable: (name: string) => Record<string, unknown>[] | undefined;
    getTableMeta: (name: string) => ResolvedTableMeta | undefined;
    foreignKeys: Resource<ForeignKeyMapping[]>;
    getOutgoingRefs: (tableName: string) => ForeignKeyMapping[];
    getIncomingRefs: (tableName: string) => ForeignKeyMapping[];
    getEnum: (name: string) => string[] | undefined;
    /** All enums for the current version (canonical name → values), schema-derived. */
    getEnums: () => Map<string, string[]> | undefined;
    /** True once schema-derived structure (columns, enums, origins) is available for this version. */
    isStructureReady: () => boolean;
    /** Schema-derived top-level column names for a table (empty if schema not yet loaded). */
    getColumns: (tableName: string) => string[];
    /** Names of every table declared by the region and/or global schema (empty until loaded). */
    getSchemaTableNames: () => string[];
    /**
     * Resolve a table name to the current version of its migration base (e.g. `deployable_desc`
     * → `deployable_desc_v3` when that's the highest version present). Identity until the schema
     * has loaded, or when the table isn't migrated.
     */
    resolveCurrentTable: (tableName: string) => string;
    /** True if `tableName` is a superseded migration version (a newer one exists this snapshot). */
    isSupersededTable: (tableName: string) => boolean;
    getColumnType: (tableName: string, columnName: string) => AlgebraicType | undefined;
    /**
     * Type context (schema + idxMap) of the module schema that *owns* `tableName` — region if the
     * region schema declares it, else global. Type `Ref` indices are only meaningful against
     * their own schema, so always pass the table whose types you intend to render. Without a
     * table name, returns the region context (global if there is no region schema).
     */
    getTypeContext: (tableName?: string) => { schema: SpacetimeDBSchema; idxMap: Map<number, string> } | undefined;
    getDisplayNames: (tableName: string) => Map<string, string> | undefined;
    /**
     * Version-history entries for a migration-base table name (resolve with `migrationBase` first).
     * Not version-scoped: reflects the full history across all versions. Returns `undefined` while
     * `history.json` is still loading, or `[]` once loaded if the table has no recorded changes.
     */
    getTableHistory: (base: string) => TableHistoryEntry[] | undefined;
    /**
     * Version-history entries for one object (by primary key) within a migration-base table.
     * Lazily fetches (and caches) that table's `history/<base>.json` on first call. Returns
     * `undefined` while that fetch is in flight (or hasn't been kicked off yet), or `[]` once
     * resolved if the object has no recorded changes / the table has no history file at all.
     */
    getObjectHistory: (base: string, id: string) => ObjectHistoryEntry[] | undefined;
    manifest: Resource<DefManifest | null>;
    /** Region module schema. */
    schema: Resource<SpacetimeDBSchema | null>;
    /** Global module schema (null when the version has none, e.g. not backfilled). */
    globalSchema: Resource<SpacetimeDBSchema | null>;
    searchIndex: Resource<SearchIndex | null>;
    tag: Accessor<string>;
}

export {isStaticTable};

interface VersionCaches {
    manifests: Map<string, DefManifest | null>;
    schemas: Map<string, SpacetimeDBSchema | null>;
    globalSchemas: Map<string, SpacetimeDBSchema | null>;
    /**
     * Type-index maps keyed by the *schema object identity* (not by tag). Keying by tag is
     * unsafe: while a new version's schema is still loading, `schema()` transiently returns
     * the previous version's schema, so a tag-keyed cache could permanently store an idxMap
     * built from the wrong schema (causing Ref indices to resolve to the wrong type names).
     */
    idxMaps: WeakMap<SpacetimeDBSchema, Map<number, string>>;
    /**
     * Schema-derived structural metadata (columns, enums, pk, visibility), keyed by schema
     * object identity for the same staleness-safety reason as `idxMaps`.
     */
    derived: WeakMap<SpacetimeDBSchema, { global: SpacetimeDBSchema | null; derived: DerivedSchema }>;
    /** tag → tableName → rows */
    tables: Map<string, Map<string, Record<string, unknown>[]>>;
    /** tag → tableName → pk → label */
    displayNames: Map<string, Map<string, Map<string, string>>>;
    displayNameVersion: Accessor<number>;
    bumpDisplayNameVersion: () => void;
    /** Search index cache: tag → SearchIndex */
    searchIndexes: Map<string, SearchIndex | null>;
    /** Deduplication: in-flight fetches for manifests and schemas */
    inFlightManifests: Map<string, Promise<DefManifest | null>>;
    inFlightSchemas: Map<string, Promise<SpacetimeDBSchema | null>>;
    inFlightGlobalSchemas: Map<string, Promise<SpacetimeDBSchema | null>>;
    inFlightSearches: Map<string, Promise<SearchIndex | null>>;

    objectHistories: Map<string, ObjectHistory | null>;
    inFlightObjectHistories: Map<string, Promise<void>>;
    objectHistoryVersion: Accessor<number>;
    bumpObjectHistoryVersion: () => void;
}

interface DataRegistry {
    versions: Resource<VersionEntry[]>;
    createVersionedStore: (tagSignal: Accessor<string>) => DataStore;
}

export const DataRegistryContext = createContext<DataRegistry>();

interface DataScope {
    store: DataStore;
    tag: Accessor<string>;
    setTag: (tag: string) => void;
    versions: Resource<VersionEntry[]>;
}

export const DataScopeContext = createContext<DataScope>();

export const DataProvider: ParentComponent = (props) => {
    const [versions] = createResource(async (): Promise<VersionEntry[]> => {
        try {
            const res = await fetch(`${DATA_CDN_BASE}/versions.json`);
            if (!res.ok) throw new Error(res.statusText);
            const raw = await res.json() as VersionEntry[];
            return raw.map((v) => ({
                tag: v.tag,
                label: v.label,
                description: v.description,
            }));
        } catch (e) {
            console.warn("[cereal] Could not load versions.json:", e);
            return [];
        }
    });

    const [tableHistory] = createResource(async (): Promise<TableHistory> => {
        try {
            const res = await fetch(`${DATA_CDN_BASE}/history.json`);
            if (!res.ok) throw new Error(res.statusText);
            return await res.json() as TableHistory;
        } catch (e) {
            console.warn("[cereal] Could not load history.json:", e);
            return {};
        }
    });

    const [displayNameVersion, setDisplayNameVersion] = createSignal(0);
    const [objectHistoryVersion, setObjectHistoryVersion] = createSignal(0);
    const caches: VersionCaches = {
        manifests: new Map(),
        schemas: new Map(),
        globalSchemas: new Map(),
        idxMaps: new WeakMap(),
        derived: new WeakMap(),
        tables: new Map(),
        displayNames: new Map(),
        displayNameVersion,
        bumpDisplayNameVersion: () => setDisplayNameVersion((v) => v + 1),
        searchIndexes: new Map(),
        inFlightManifests: new Map(),
        inFlightSchemas: new Map(),
        inFlightGlobalSchemas: new Map(),
        inFlightSearches: new Map(),
        objectHistories: new Map(),
        inFlightObjectHistories: new Map(),
        objectHistoryVersion,
        bumpObjectHistoryVersion: () => setObjectHistoryVersion((v) => v + 1),
    };

    function createVersionedStore(tagSignal: Accessor<string>): DataStore {
        // Load (and cache) a manifest for an *explicit* version, independent of the reactive
        // `tagSignal`. Used both by the reactive `manifest` resource and by version-explicit
        // display-name resolution, so async work always targets the right version's manifest
        // instead of whatever `manifest()` transiently happens to be mid-version-switch.
        async function loadManifest(ver: string): Promise<DefManifest | null> {
            // "__pending__" is the placeholder before real versions load — skip fetching
            if (!ver || ver === "__pending__") return null;
            if (caches.manifests.has(ver)) return caches.manifests.get(ver)!;
            // Deduplicate concurrent fetches for the same version
            if (caches.inFlightManifests.has(ver)) return caches.inFlightManifests.get(ver)!;
            const promise = (async () => {
                try {
                    const res = await fetch(`${DATA_CDN_BASE}/data/${ver}/version_${ver}.json`);
                    if (!res.ok) throw new Error(res.statusText);
                    const m = await res.json() as DefManifest;
                    caches.manifests.set(ver, m);
                    return m;
                } catch (e) {
                    console.warn(`[cereal] Could not load manifest for "${ver}":`, e);
                    caches.manifests.set(ver, null);
                    return null;
                } finally {
                    caches.inFlightManifests.delete(ver);
                }
            })();
            caches.inFlightManifests.set(ver, promise);
            return promise;
        }

        const [manifest] = createResource(tagSignal, loadManifest);

        /** Fetch (deduped + cached) one of a version's module schemas. */
        function loadSchemaFile(
            ver: string,
            file: string,
            cache: Map<string, SpacetimeDBSchema | null>,
            inFlight: Map<string, Promise<SpacetimeDBSchema | null>>,
        ): Promise<SpacetimeDBSchema | null> {
            if (!ver || ver === "__pending__") return Promise.resolve(null);
            if (cache.has(ver)) return Promise.resolve(cache.get(ver)!);
            if (inFlight.has(ver)) return inFlight.get(ver)!;
            const promise = (async () => {
                try {
                    const res = await fetch(`${DATA_CDN_BASE}/data/${ver}/${file}`);
                    if (!res.ok) throw new Error(res.statusText);
                    const s = withViewTables(await res.json() as SpacetimeDBSchema);
                    cache.set(ver, s);
                    return s;
                } catch (e) {
                    console.warn(`[cereal] Could not load ${file} for "${ver}":`, e);
                    cache.set(ver, null);
                    return null;
                } finally {
                    inFlight.delete(ver);
                }
            })();
            inFlight.set(ver, promise);
            return promise;
        }

        const [schema] = createResource(tagSignal, (ver) =>
            loadSchemaFile(ver, "region_schema.json", caches.schemas, caches.inFlightSchemas));

        // Not every version has a global schema (older/unpaired ones don't) — null just means
        // the view degrades to region-only.
        const [globalSchema] = createResource(tagSignal, (ver) =>
            loadSchemaFile(ver, "global_schema.json", caches.globalSchemas, caches.inFlightGlobalSchemas));

        const settled = () => {
            const m = manifest();
            return m !== undefined ? {m} : undefined;
        };

        const [searchIndex] = createResource(tagSignal, async (ver): Promise<SearchIndex | null> => {
            if (!ver || ver === "__pending__") return null;
            if (caches.searchIndexes.has(ver)) return caches.searchIndexes.get(ver)!;
            if (caches.inFlightSearches.has(ver)) return caches.inFlightSearches.get(ver)!;
            const promise = (async () => {
                try {
                    const res = await fetch(`${DATA_CDN_BASE}/data/${ver}/search_${ver}.json`);
                    if (!res.ok) throw new Error(res.statusText);
                    const idx = await res.json() as SearchIndex;
                    caches.searchIndexes.set(ver, idx);
                    return idx;
                } catch (e) {
                    console.warn(`[cereal] Could not load search index for "${ver}":`, e);
                    caches.searchIndexes.set(ver, null);
                    return null;
                } finally {
                    caches.inFlightSearches.delete(ver);
                }
            })();
            caches.inFlightSearches.set(ver, promise);
            return promise;
        });

        const [tableIndex] = createResource(
            // Re-derive when either the manifest or the schema (→ derived structure) changes.
            () => {
                const m = manifest();
                if (m === undefined) return undefined;
                return {m, d: getDerived()};
            },
            ({m, d}): TableIndex[] => {
                if (!m) return [];
                const inManifest = new Set(m.tables.map((t) => t.name));
                // Global-only tables aren't in the (region-derived) manifest; add them from the schema.
                const globalOnly = [...(d?.tables.keys() ?? [])].filter((name) => !inManifest.has(name));
                return [
                    ...m.tables.map((slim) => ({name: slim.name, slim})),
                    ...globalOnly.map((name) => ({name, slim: undefined})),
                ]
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map(({name, slim}) => ({name, meta: buildResolvedMeta(slim, name, d)}));
            },
        );

        const [foreignKeys] = createResource(settled, ({m}): ForeignKeyMapping[] => m?.foreignKeys ?? []);

        /**
         * Schema-derived structural metadata (columns, enums, pk, visibility) for the current
         * version, cached by schema identity. Reactive on `schema()`; returns null until the
         * schema has loaded — callers reading structural fields must tolerate the empty case
         * (they re-run once the schema resolves).
         */
        function getDerived(): DerivedSchema | null {
            // Wait for both schema fetches so tables aren't briefly tagged region-only (and
            // enums/columns don't flicker) while the global schema is still in flight.
            if (globalSchema.loading) return null;
            const s = schema();
            if (!s) return null;
            const g = globalSchema() ?? null;
            let entry = caches.derived.get(s);
            if (!entry || entry.global !== g) {
                entry = {global: g, derived: deriveMergedSchema(s, g)};
                caches.derived.set(s, entry);
            }
            return entry.derived;
        }

        /** The schema that owns `tableName`'s types: region if declared there, else global. */
        function owningSchema(tableName?: string): SpacetimeDBSchema | null {
            const r = schema() ?? null;
            const g = globalSchema() ?? null;
            if (!tableName) return r ?? g;
            if (r?.tables?.some((t) => t.name === tableName)) return r;
            if (g?.tables?.some((t) => t.name === tableName)) return g;
            return r ?? g;
        }

        function getIdxMapFor(s: SpacetimeDBSchema): Map<number, string> {
            // Cache by schema identity so the idxMap always matches the schema it pairs with,
            // even if a resource transiently returns a stale schema during version switches.
            let map = caches.idxMaps.get(s);
            if (!map) {
                map = buildTypeIndexMap(s);
                caches.idxMaps.set(s, map);
            }
            return map;
        }

        /** Merge a slim manifest `TableMeta` with schema-derived structure into a `ResolvedTableMeta`. */
        function buildResolvedMeta(
            slim: TableMeta | undefined,
            name: string,
            d: DerivedSchema | null,
        ): ResolvedTableMeta {
            const dt = d?.tables.get(name);
            const enumValues: Record<string, string[]> = {};
            if (d && dt) {
                for (const [col, enumName] of Object.entries(dt.enumColumnNames)) {
                    const v = d.enums.get(enumName);
                    if (v) enumValues[col] = v;
                }
            }
            return {
                name,
                primaryKey: slim?.primaryKey ?? dt?.primaryKey,
                displayField: slim?.displayField,
                rowCount: slim?.rowCount ?? 0,
                isPublic: slim?.isPublic ?? dt?.isPublic ?? true,
                // Only manifest entries have dumped rows (global-only tables never do).
                hasRows: slim?.isPublic ?? false,
                spriteFields: slim?.spriteFields ?? [],
                columns: dt?.columns ?? [],
                enumValues,
                origin: dt?.origin ?? "region",
                schemaMismatches: dt?.mismatches,
            };
        }

        function getTableMeta(name: string): ResolvedTableMeta | undefined {
            const m = manifest();
            const d = getDerived();
            const slim = m?.tables.find((t) => t.name === name);
            // Known to exist if it's in the manifest OR the schema (covers schema-only tables
            // viewed before the manifest registers them).
            if (!slim && !d?.tables.has(name)) return undefined;
            return buildResolvedMeta(slim, name, d);
        }

        const outgoingRefsMap = createMemo(() => {
            const map = new Map<string, ForeignKeyMapping[]>();
            for (const fk of foreignKeys() ?? []) {
                const list = map.get(fk.sourceTable);
                if (list) list.push(fk);
                else map.set(fk.sourceTable, [fk]);
            }
            return map;
        });

        const incomingRefsMap = createMemo(() => {
            const map = new Map<string, ForeignKeyMapping[]>();
            const add = (target: string, fk: ForeignKeyMapping) => {
                const list = map.get(target);
                if (list) {
                    if (!list.includes(fk)) list.push(fk);
                } else map.set(target, [fk]);
            };
            for (const fk of foreignKeys() ?? []) {
                add(fk.targetTable, fk);
                for (const t of fk.targetTables ?? []) {
                    if (t !== fk.targetTable) add(t, fk);
                }
                for (const cond of fk.conditionalTargets ?? []) {
                    if (cond.targetTable && cond.targetTable !== fk.targetTable)
                        add(cond.targetTable, fk);
                }
            }
            return map;
        });

        /** Tables that get synthetic display names assembled from other tables. */
        const syntheticDisplayNameTables = new Set(["extraction_recipe_desc"]);

        /**
         * Resolve (slim) table meta for an *explicit* version, awaiting that version's manifest.
         * Only `primaryKey`/`displayField` are needed by display-name resolution, and both live
         * in the manifest — so no schema load is required here. Unlike `getTableMeta`, this never
         * reads the reactive `manifest()` accessor, so it can't resolve against `undefined`
         * (mid-load) or the wrong (previous) version while async work for `ver` is in flight.
         */
        async function metaForVersion(ver: string, name: string): Promise<TableMeta | undefined> {
            const m = await loadManifest(ver);
            return m?.tables.find((t) => t.name === name);
        }

        /**
         * Ensure the display-name map for `(ver, name)` exists. Idempotent and
         * version-explicit, so it's safe to call even when rows came from cache — which is
         * exactly the case that previously left the cache permanently missing names: a version
         * first fetched while its manifest was mid-switch would skip name population, cache its
         * rows, and never retry. Awaiting the version's manifest removes that timing dependency.
         */
        async function ensureDisplayNames(ver: string, name: string, rows: Record<string, unknown>[]) {
            // Already populated (or async resolution already kicked off) for this version.
            if (caches.displayNames.get(ver)?.has(name)) return;

            const meta = await metaForVersion(ver, name);
            if (!meta?.primaryKey) return;

            let dnVersionMap = caches.displayNames.get(ver);
            if (!dnVersionMap) {
                dnVersionMap = new Map();
                caches.displayNames.set(ver, dnVersionMap);
            }
            // Re-check after the await — another caller may have populated it meanwhile.
            if (dnVersionMap.has(name)) return;

            if (meta.displayField) {
                const map = new Map<string, string>();
                for (const row of rows) {
                    const pk = String(row[meta.primaryKey]);
                    const label = row[meta.displayField];
                    if (label) map.set(pk, String(label));
                }
                dnVersionMap.set(name, map);
                caches.bumpDisplayNameVersion();

                if (name === "crafting_recipe_desc") {
                    resolveCraftingRecipeNames(ver, rows, meta.primaryKey, map)
                        .then(() => caches.bumpDisplayNameVersion())
                        .catch(() => {});
                }
                return;
            }

            // Tables that need synthetic display names but have no displayField. The map is
            // created here so resolvers can populate it freely.
            if (syntheticDisplayNameTables.has(name)) {
                const map = new Map<string, string>();
                dnVersionMap.set(name, map);
                caches.bumpDisplayNameVersion();
                if (name === "extraction_recipe_desc") {
                    resolveExtractionRecipeNames(ver, rows, meta.primaryKey, map)
                        .then(() => caches.bumpDisplayNameVersion())
                        .catch(() => {});
                }
            }
        }

        async function fetchTable(name: string): Promise<Record<string, unknown>[]> {
            return fetchTableFor(tagSignal(), name);
        }

        function getTableHistory(base: string): TableHistoryEntry[] | undefined {
            const h = tableHistory();
            return h === undefined ? undefined : (h[base] ?? []);
        }

        /** Kicks off (and caches) the `history/<base>.json` fetch; idempotent. */
        function ensureObjectHistory(base: string): void {
            if (caches.objectHistories.has(base) || caches.inFlightObjectHistories.has(base)) return;
            const promise = (async () => {
                try {
                    const res = await fetch(`${DATA_CDN_BASE}/history/${base}.json`);
                    if (!res.ok) throw new Error(res.statusText);
                    caches.objectHistories.set(base, await res.json() as ObjectHistory);
                } catch (e) {
                    console.warn(`[cereal] Could not load object history for "${base}":`, e);
                    caches.objectHistories.set(base, null);
                } finally {
                    caches.inFlightObjectHistories.delete(base);
                    caches.bumpObjectHistoryVersion();
                }
            })();
            caches.inFlightObjectHistories.set(base, promise);
        }

        function getObjectHistory(base: string, id: string): ObjectHistoryEntry[] | undefined {
            caches.objectHistoryVersion(); // reactive dep
            const cached = caches.objectHistories.get(base);
            if (cached === undefined) {
                ensureObjectHistory(base);
                return undefined;
            }
            return cached?.[id] ?? [];
        }

        /**
         * Version-explicit row fetch + display-name population. All async name resolution flows
         * through here with an explicit `ver`, so dependent-table fetches (e.g. resource_desc
         * for extraction recipes) always target the same version as the rows being resolved —
         * never whatever `tagSignal()` happens to be by the time the promise runs.
         */
        async function fetchTableFor(ver: string, name: string): Promise<Record<string, unknown>[]> {
            let vCache = caches.tables.get(ver);
            if (!vCache) {
                vCache = new Map();
                caches.tables.set(ver, vCache);
            }

            let rows = vCache.get(name);
            if (!rows) {
                let res: Response;
                try {
                    res = await fetch(`${DATA_CDN_BASE}/data/${ver}/static/${name}.json`);
                } catch (e) {
                    throw new Error(`[cereal] Network error fetching "${name}": ${e}`);
                }
                if (!res.ok) throw new Error(`[cereal] HTTP ${res.status} fetching "${name}"`);

                try {
                    rows = (await res.json()) as Record<string, unknown>[];
                } catch (e) {
                    throw new Error(`[cereal] Failed to parse JSON for "${name}": ${e}`);
                }
                vCache.set(name, rows);
            }

            // Always ensure display names — even when rows came from cache — so a version first
            // fetched before its manifest/deps were ready doesn't stay stuck without names.
            await ensureDisplayNames(ver, name, rows);
            return rows;
        }

        async function resolveCraftingRecipeNames(
            ver: string,
            rows: Record<string, unknown>[],
            primaryKey: string,
            map: Map<string, string>,
        ) {
            await Promise.all([fetchTableFor(ver, "item_desc").catch(() => []), fetchTableFor(ver, "cargo_desc").catch(() => [])]);
            const dnVer = caches.displayNames.get(ver);
            const itemById = dnVer?.get("item_desc") ?? new Map<string, string>();
            const cargoById = dnVer?.get("cargo_desc") ?? new Map<string, string>();

            const lookupStack = (stack: unknown): {name: string | undefined; id: number | undefined} => {
                if (!stack || typeof stack !== "object" || Array.isArray(stack)) return {name: undefined, id: undefined};
                const s = stack as Record<string, unknown>;
                const id = String(s["item_id"] ?? "");
                const name = String(s["item_type"] ?? "") === "Cargo" ? cargoById.get(id) : itemById.get(id);
                return {name, id: id === "" ? undefined : Number(id)};
            };

            for (const row of rows) {
                const key = String(row[primaryKey]);
                const template = map.get(key);
                if (!template) continue;
                const crafted = row["crafted_item_stacks"];
                const consumed = row["consumed_item_stacks"];
                const output = lookupStack(Array.isArray(crafted) ? crafted[0] : crafted);
                const input = lookupStack(Array.isArray(consumed) ? consumed[0] : consumed);
                map.set(key, formatCraftingRecipeName(template, output.name, input.name, output.id));
            }
        }

        async function resolveExtractionRecipeNames(
            ver: string,
            rows: Record<string, unknown>[],
            primaryKey: string,
            map: Map<string, string>,
        ) {
            await fetchTableFor(ver, "resource_desc").catch(() => []);
            const resourceById = caches.displayNames.get(ver)?.get("resource_desc") ?? new Map<string, string>();
            for (const row of rows) {
                const resourceId = String(row["resource_id"] ?? "");
                const resourceName = resourceById.get(resourceId);
                const verbPhrase = row["verb_phrase"] ?? "Extract";
                if (resourceName) map.set(String(row[primaryKey]), `${verbPhrase} ${resourceName}`);
            }
        }

        return {
            tableIndex,
            fetchTableFor,
            getTable: (name) => caches.tables.get(tagSignal())?.get(name),
            getTableMeta,
            foreignKeys,
            getOutgoingRefs: (t) => outgoingRefsMap().get(t) ?? [],
            getIncomingRefs: (t) => incomingRefsMap().get(t) ?? [],
            getEnum: (name) => getDerived()?.enums.get(name),
            getEnums: () => getDerived()?.enums,
            isStructureReady: () => getDerived() != null,
            getColumns: (name) => getDerived()?.tables.get(name)?.columns ?? [],
            getSchemaTableNames: () => [...(getDerived()?.tables.keys() ?? [])],
            resolveCurrentTable: (name) => getDerived()?.migration.resolveCurrent(name) ?? name,
            isSupersededTable: (name) => getDerived()?.migration.isSuperseded(name) ?? false,
            getColumnType: (tableName, columnName) => {
                const s = owningSchema(tableName);
                return s ? getColumnTypeElement(tableName, columnName, s) : undefined;
            },
            getTypeContext: (tableName) => {
                const s = owningSchema(tableName);
                return s ? {schema: s, idxMap: getIdxMapFor(s)} : undefined;
            },
            getDisplayNames: (name: string) => {
                caches.displayNameVersion(); // reactive dep
                return caches.displayNames.get(tagSignal())?.get(name);
            },
            getTableHistory,
            getObjectHistory,
            manifest,
            schema,
            globalSchema,
            searchIndex,
            tag: tagSignal,
        };
    }

    return (
        <DataRegistryContext.Provider value={{versions, createVersionedStore}}>
            {props.children}
        </DataRegistryContext.Provider>
    );
};

export interface VersionScopeProviderProps {
    syncUrl?: boolean;
    initialTag?: string;
}

export const VersionScopeProvider: ParentComponent<VersionScopeProviderProps> = (props) => {
    const registry = useContext(DataRegistryContext);
    if (!registry) throw new Error("VersionScopeProvider must be inside DataProvider");

    const [searchParams, setSearchParams] = useSearchParams();
    const location = useLocation();
    const syncUrl = () => props.syncUrl !== false;

    const [tag, setTag] = createSignal<string | null>(props.initialTag ?? null);
    let initialized = false;

    // Don't expose "__pending__" to the store — wait for the real version list
    const resolvedTag: Accessor<string> = () => tag() ?? "__pending__";

    // ── URL→tag: initialize from URL/versions, then react to explicit URL version changes ──
    createEffect(() => {
        if (!syncUrl()) return;
        const vList = registry.versions();
        if (!vList?.length) return;
        const urlTag = (searchParams.version as string | undefined) || undefined;
        const latest = vList[0].tag;

        if (!initialized) {
            initialized = true;
            if (urlTag && vList.some((v) => v.tag === urlTag)) {
                setTag(urlTag);
            } else {
                if (urlTag) setSearchParams({version: undefined}, {replace: true});
                setTag(latest);
            }
            return;
        }

        // Post-init: update tag only when URL explicitly carries a (different) valid version.
        // When urlTag is absent (e.g. a plain link stripped it), leave tag alone —
        // the tag→URL effect below will add it back.
        const currentTag = untrack(tag);
        if (urlTag && urlTag !== currentTag) {
            if (vList.some((v) => v.tag === urlTag)) {
                setTag(urlTag);
            } else {
                setSearchParams({version: undefined}, {replace: true});
            }
        }
    });

    // ── tag→URL: after every navigation or tag change, ensure URL version param is correct ──
    // Tracks location.pathname + location.search so it re-runs on every router navigation.
    // Uses setSearchParams (router-owned) so the router never overwrites our change afterward.
    createEffect(() => {
        const currentTag = tag();
        const _path = location.pathname;   // track navigation
        const urlSearch = location.search; // track search param changes

        if (!syncUrl() || !initialized || !currentTag || currentTag === "__pending__") return;

        const vList = untrack(() => registry.versions());
        if (!vList?.length) return;
        const latest = vList[0].tag;

        const urlParams = new URLSearchParams(urlSearch);
        const urlTag = urlParams.get("version") || undefined;

        if (currentTag === latest) {
            if (urlTag) setSearchParams({version: undefined}, {replace: true});
        } else {
            if (urlTag !== currentTag) setSearchParams({version: currentTag}, {replace: true});
        }
    });

    const store = registry.createVersionedStore(resolvedTag);

    return (
        <DataScopeContext.Provider value={{store, tag: resolvedTag, setTag, versions: registry.versions}}>
            {props.children}
        </DataScopeContext.Provider>
    );
};

export function useData(): DataStore {
    const ctx = useContext(DataScopeContext);
    if (!ctx) throw new Error("useData must be used within VersionScopeProvider");
    return ctx.store;
}

export function useVersions() {
    const ctx = useContext(DataScopeContext);
    if (!ctx) throw new Error("useVersions must be used within VersionScopeProvider");
    return {
        versions: ctx.versions,
        currentTag: ctx.tag,
        setCurrentTag: ctx.setTag,
    };
}

interface CompareScope {
    fromStore: DataStore;
    toStore: DataStore;
    fromTag: Accessor<string>;
    toTag: Accessor<string>;
    setFrom: (tag: string) => void;
    setTo: (tag: string) => void;
    versions: Resource<VersionEntry[]>;
}

const CompareScopeContext = createContext<CompareScope>();

/**
 * Provides two independent versioned data stores (`from` = older, `to` = newer) so a single
 * component can compute diffs against both versions. Reads/writes `from`/`to` search params,
 * normalizes order (older first), and defaults `to` to the latest version.
 */
export const CompareScopeProvider: ParentComponent = (props) => {
    const registry = useContext(DataRegistryContext);
    if (!registry) throw new Error("CompareScopeProvider must be inside DataProvider");

    const [searchParams, setSearchParams] = useSearchParams();

    /** Index of a tag in the versions list (lower index = newer). -1 if unknown. */
    const indexOf = (tag: string | undefined): number => {
        const list = registry.versions();
        if (!list || !tag) return -1;
        return list.findIndex((v) => v.tag === tag);
    };

    // Resolved, normalized tags. `from` is always the older (higher index) of the two.
    const rawFrom = (): string | undefined => {
        const v = searchParams.from;
        return (Array.isArray(v) ? v[0] : v) || undefined;
    };
    const rawTo = (): string | undefined => {
        const v = searchParams.to;
        return (Array.isArray(v) ? v[0] : v) || undefined;
    };

    const fromTag: Accessor<string> = () => {
        const list = registry.versions();
        if (!list?.length) return "__pending__";
        const latest = list[0].tag;
        const f = rawFrom();
        const t = rawTo() ?? latest;
        const fi = indexOf(f);
        const ti = indexOf(t);
        // Default `from` to the version just before `to` when not specified.
        if (fi === -1) {
            const tIdx = ti === -1 ? 0 : ti;
            return list[Math.min(tIdx + 1, list.length - 1)].tag;
        }
        // Older = higher index.
        return fi >= ti ? f! : t;
    };

    const toTag: Accessor<string> = () => {
        const list = registry.versions();
        if (!list?.length) return "__pending__";
        const latest = list[0].tag;
        const f = rawFrom();
        const t = rawTo() ?? latest;
        const fi = indexOf(f);
        const ti = indexOf(t);
        if (fi === -1) return t;
        return fi >= ti ? t : f!;
    };

    const setFrom = (tag: string) => setSearchParams({from: tag, to: rawTo() ?? toTag()});
    const setTo = (tag: string) => setSearchParams({from: rawFrom() ?? fromTag(), to: tag});

    const fromStore = registry.createVersionedStore(fromTag);
    const toStore = registry.createVersionedStore(toTag);

    return (
        <CompareScopeContext.Provider
            value={{fromStore, toStore, fromTag, toTag, setFrom, setTo, versions: registry.versions}}
        >
            {props.children}
        </CompareScopeContext.Provider>
    );
};

export function useCompare(): CompareScope {
    const ctx = useContext(CompareScopeContext);
    if (!ctx) throw new Error("useCompare must be used within CompareScopeProvider");
    return ctx;
}
