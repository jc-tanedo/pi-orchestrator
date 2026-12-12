import type { ExecutionMode } from '../shared/mode.js'
export function isOrchestratorSelection(provider: string | null, model: string | null): boolean
export function modeFromMetadata(metadata: Readonly<Record<string, unknown>>): ExecutionMode
export function metadataPatch(mode: string): { 'pi-orchestrator.mode': string | null } | null
