/* tslint:disable */
/* eslint-disable */

/**
 * 运行期加列：扩展表结构并为已有行回填默认值。
 * fs_json 为单个 FieldSchema 的 JSON，例如 {"type":"integer","nullable":true,"default":0}
 */
export function jsql_add_column(table: string, name: string, fs_json: string): string;

export function jsql_aggregate(table: string, op: string, field: string): string;

export function jsql_begin_tx(): string;

export function jsql_commit_tx(tx_id: string): string;

export function jsql_count(table: string): string;

export function jsql_create_table(name: string, schema_json: string): string;

export function jsql_drop_table(name: string): string;

export function jsql_find(table: string, filter_json: string, limit: number, offset: number): string;

export function jsql_find_by_id(table: string, id: bigint): string;

export function jsql_find_by_ids(table: string, ids_json: string): string;

export function jsql_insert(table: string, data_json: string): string;

export function jsql_insert_buf(table: string, data: Uint8Array | number[]): string;

export function jsql_insert_buf_count(table: string, data: Uint8Array | number[]): string;

export function jsql_insert_json(table: string, json: string): string;

/**
 * JSON 字符串直接插入（绕过 JS encodeBatch 二进制序列化）
 */
export function jsql_insert_raw(table: string, raw_json: string): string;

export function jsql_remove_by_id(table: string, id: bigint): string;

export function jsql_remove_by_ids(table: string, ids_json: string): string;

export function jsql_reset(): void;

export function jsql_rollback_tx(tx_id: string): string;

export function jsql_update_by_id(table: string, id: bigint, data_json: string): string;

export function jsql_update_by_ids(table: string, batch_json: string): string;
