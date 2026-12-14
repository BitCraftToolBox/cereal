import type {SpacetimeDBSchema} from "../../src/lib/schema";
import type {SchemaInfo} from "./table-meta";
import {createSchemaTypeContext} from "../../src/lib/schemaDerive";

interface SchemaAnalysis {
    schemaTableInfo: Map<string, SchemaInfo>;
}

export function buildSchemaAnalysis(regionSchema: SpacetimeDBSchema): SchemaAnalysis {
    // Shared, drift-proof type/enum derivation (same module the frontend uses).
    const ctx = createSchemaTypeContext(regionSchema);
    const {collectProductFields} = ctx;

    const schemaTableInfo = new Map<string, SchemaInfo>();
    for (const schemaTable of regionSchema.tables) {
        const typeDef = regionSchema.typespace.types[schemaTable.product_type_ref];
        const columns: string[] = [];
        const enumColumns: string[] = [];
        const enumVariants: Record<string, string[]> = {};
        collectProductFields(typeDef?.Product?.elements ?? [], "", columns, enumColumns, enumVariants);

        const isPublic = "Public" in schemaTable.table_access;
        const schemaPrimaryKey = schemaTable.primary_key.length === 1
            ? columns[schemaTable.primary_key[0]]
            : undefined;

        schemaTableInfo.set(schemaTable.name, {
            columns,
            isPublic,
            enumColumns,
            enumVariants,
            schemaPrimaryKey,
            productTypeRef: schemaTable.product_type_ref,
        });
    }

    return {schemaTableInfo};
}
