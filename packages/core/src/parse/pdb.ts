/** PDB-like text parser (PDB, PDBQT, PQR). @module @gcszhn/mol4agent-core/parse/pdb */
import type { AssemblySummary, MolFormat, StructureSummary } from '../protocol.ts'
import { SummaryBuilder } from './aggregate.ts'

/**
 * Summarize fixed-column ATOM/HETATM records.
 *
 * PDBQT and PQR keep the PDB chain/residue columns closely enough for a
 * summary; their chemistry columns are ignored.
 */
export function summarizePdbLike(text: string, format: MolFormat, label?: string): StructureSummary {
  const builder = new SummaryBuilder()
  let model = 1
  let sawModel = false
  const models = new Set<number>()
  for (const line of text.split('\n')) {
    const record = line.slice(0, 6).trim()
    if (record === 'MODEL') {
      sawModel = true
      model = parseModelNumber(line, model)
      continue
    }
    if (record === 'TITLE') {
      builder.setTitle(line.slice(10).trim())
      continue
    }
    if (record !== 'ATOM' && record !== 'HETATM') continue
    const altLoc = line.charAt(16)
    if (altLoc !== ' ' && altLoc !== 'A') continue
    const compId = line.slice(17, 20).trim() || 'UNK'
    const chainId = line.slice(21, 22).trim() || '_'
    const seqId = line.slice(22, 26).trim() || '?'
    const insCode = line.charAt(26).trim()
    models.add(model)
    builder.atom(
      { record: record === 'ATOM' ? 'atom' : 'hetatm', compId, chainId, seqId: insCode === '' ? seqId : `${seqId}${insCode}` },
      model,
    )
  }
  if (sawModel) builder.setModelCount(models.size || 1)
  builder.setAssemblies(parsePdbAssemblies(text))
  return builder.finish(format, label)
}

function parseModelNumber(line: string, fallback: number): number {
  const parsed = Number.parseInt(line.slice(10, 14).trim(), 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Parse `REMARK 350` biological assemblies.
 *
 * The block is line-oriented: `BIOMOLECULE:` starts an assembly, the author or
 * software description line names it, and one or more `APPLY THE FOLLOWING TO
 * CHAINS:`/`AND CHAINS:` lines list its chains. Non-crystallographic and
 * crystallographic operators follow but are not needed to choose an assembly.
 */
export function parsePdbAssemblies(text: string): AssemblySummary[] {
  const assemblies: AssemblySummary[] = []
  let current: { id: string; details?: string; chains: string[] } | undefined
  const flush = (): void => {
    if (current === undefined) return
    assemblies.push({
      id: current.id,
      ...(current.details === undefined ? {} : { details: current.details }),
      chains: [...new Set(current.chains)],
    })
    current = undefined
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('REMARK 350')) continue
    const body = line.slice(10).trim()
    if (body === '') continue
    const biomolecule = /^BIOMOLECULE:\s*(.+)$/u.exec(body)
    if (biomolecule !== null) {
      flush()
      // Assembly ids are integers in PDB; ignore a parenthesized name if one
      // appears after the id.
      const id = biomolecule[1]!.trim().split(/\s+/u)[0]!
      if (id !== '') current = { id, chains: [] }
      continue
    }
    if (current === undefined) continue
    if (/^AUTHOR DETERMINED BIOLOGICAL UNIT:/u.test(body)
      || /^SOFTWARE DETERMINED QUATERNARY STRUCTURE:/u.test(body)) {
      // Keep the label too: "AUTHOR DETERMINED BIOLOGICAL UNIT: DIMERIC" is
      // more self-describing than the bare "DIMERIC".
      current.details ??= body
      continue
    }
    const apply = /^(?:IN ADDITION )?APPLY THE FOLLOWING TO CHAINS:\s*(.*)$/u.exec(body)
      ?? /^AND CHAINS:\s*(.*)$/u.exec(body)
    if (apply !== null) {
      for (const chain of apply[1]!.split(/[,\s]+/u)) {
        const id = chain.trim()
        if (id !== '') current.chains.push(id)
      }
    }
  }
  flush()
  return assemblies
}
