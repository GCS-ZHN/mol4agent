/** Minimal mmCIF summary parser: reads `_atom_site` and the assembly tables. @module @gcszhn/mol4agent-core/parse/cif */
import type { AssemblySummary, MolFormat, StructureSummary } from '../protocol.ts'
import { SummaryBuilder } from './aggregate.ts'

/**
 * Summarize an mmCIF file by reading its `_atom_site` loop.
 *
 * This intentionally does not build a full CIF data model: it understands loop
 * tags, quoted values, and the handful of columns a summary needs. Anything
 * fancier (multi-line semicolon rows in `_atom_site`) is skipped rather than
 * guessed.
 */
export function summarizeCif(text: string, format: MolFormat, label?: string): StructureSummary {
  const builder = new SummaryBuilder()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (line.startsWith('_struct.title')) {
      const rest = line.slice('_struct.title'.length).trim()
      const title = rest.startsWith(';') ? rest.slice(1).trim() : unquote(rest)
      builder.setTitle(title)
      continue
    }
    if (line !== 'loop_') continue
    let cursor = i + 1
    const tags: string[] = []
    while (cursor < lines.length && lines[cursor]!.trim().startsWith('_')) {
      tags.push(lines[cursor]!.trim())
      cursor += 1
    }
    if (tags.length === 0 || !tags.every(tag => tag.startsWith('_atom_site.'))) continue
    const columns = new Map<string, number>()
    for (const [index, tag] of tags.entries()) columns.set(tag.slice('_atom_site.'.length), index)
    const groupPdb = columns.get('group_PDB')
    const compId = columns.get('label_comp_id') ?? columns.get('auth_comp_id')
    const chain = columns.get('auth_asym_id') ?? columns.get('label_asym_id')
    const seqId = columns.get('auth_seq_id') ?? columns.get('label_seq_id')
    const insCode = columns.get('pdbx_PDB_ins_code')
    const modelColumn = columns.get('pdbx_PDB_model_num')
    if (compId === undefined || chain === undefined || seqId === undefined) continue
    const models = new Set<number>()
    for (; cursor < lines.length; cursor += 1) {
      const row = lines[cursor]!.trim()
      if (row === '' || row === '#') continue
      if (row.startsWith('_') || row === 'loop_' || row.startsWith('data_') || row.startsWith('save_')) break
      const values = tokenize(row)
      if (values.length < tags.length) continue
      const record = groupPdb === undefined ? 'atom' : values[groupPdb] === 'HETATM' ? 'hetatm' : 'atom'
      const insertion = insCode === undefined ? '' : clean(values[insCode])
      const seq = clean(values[seqId]!)
      const parsedModel = modelColumn === undefined ? 1 : Number.parseInt(clean(values[modelColumn]) ?? '', 10)
      const model = Number.isFinite(parsedModel) && parsedModel > 0 ? parsedModel : 1
      models.add(model)
      builder.atom({
        record,
        compId: clean(values[compId]!) || 'UNK',
        chainId: clean(values[chain]!) || '_',
        seqId: insertion === '' ? seq : `${seq}${insertion}`,
      }, model)
    }
    if (models.size > 0) builder.setModelCount(models.size)
    i = cursor - 1
  }
  builder.setAssemblies(parseCifAssemblies(lines))
  return builder.finish(format, label)
}

interface AssemblyDraft {
  readonly id: string
  details?: string
  oligomeric?: string
  readonly chains: string[]
}

/**
 * Parse `_pdbx_struct_assembly` and `_pdbx_struct_assembly_gen`.
 *
 * RCSB writes these as loops, while older/minimal files (and the repository
 * fixture) use one tag per line. Both shapes are handled; chains come from
 * `asym_id_list`, which is a comma- or whitespace-separated list.
 */
export function parseCifAssemblies(lines: readonly string[]): AssemblySummary[] {
  const byId = new Map<string, AssemblyDraft>()
  const order: string[] = []
  const ensure = (id: string): AssemblyDraft => {
    const existing = byId.get(id)
    if (existing !== undefined) return existing
    const created: AssemblyDraft = { id, chains: [] }
    byId.set(id, created)
    order.push(id)
    return created
  }
  const setDetails = (draft: AssemblyDraft, details: string | undefined, oligomeric: string | undefined): void => {
    if (details !== undefined && draft.details === undefined) draft.details = details
    if (oligomeric !== undefined && draft.oligomeric === undefined) draft.oligomeric = oligomeric
  }
  const addChains = (draft: AssemblyDraft, list: string | undefined): void => {
    if (list === undefined) return
    for (const chain of list.split(/[,\s]+/u)) {
      const id = chain.trim()
      if (id !== '' && !draft.chains.includes(id)) draft.chains.push(id)
    }
  }

  let singleAssemblyId: string | undefined
  let singleGenId: string | undefined
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (line === 'loop_') {
      let cursor = i + 1
      const tags: string[] = []
      while (cursor < lines.length && lines[cursor]!.trim().startsWith('_')) {
        tags.push(lines[cursor]!.trim())
        cursor += 1
      }
      const columns = new Map<string, number>()
      for (const [index, tag] of tags.entries()) columns.set(tag, index)
      const hasAssembly = [...columns.keys()].some(tag => tag.startsWith('_pdbx_struct_assembly.'))
      const hasGen = [...columns.keys()].some(tag => tag.startsWith('_pdbx_struct_assembly_gen.'))
      if (!hasAssembly && !hasGen) {
        // Skip unrelated loops (notably `_atom_site`) without tokenizing rows.
        for (; cursor < lines.length; cursor += 1) {
          const row = lines[cursor]!.trim()
          if (row === '' || row === '#' || row === 'loop_' || row.startsWith('_') || row.startsWith('data_') || row.startsWith('save_')) break
        }
        i = cursor - 1
        continue
      }
      for (; cursor < lines.length; cursor += 1) {
        const row = lines[cursor]!.trim()
        if (row === '' || row === '#' || row === 'loop_' || row.startsWith('_') || row.startsWith('data_') || row.startsWith('save_')) {
          break
        }
        const values = tokenize(row)
        const value = (tag: string): string | undefined => {
          const index = columns.get(tag)
          return index === undefined || index >= values.length ? undefined : clean(unquote(values[index]!))
        }
        if (hasAssembly) {
          const id = value('_pdbx_struct_assembly.id')
          if (id !== undefined && id !== '') {
            const draft = ensure(id)
            setDetails(draft, value('_pdbx_struct_assembly.details'), value('_pdbx_struct_assembly.oligomeric_details'))
          }
        }
        if (hasGen) {
          const id = value('_pdbx_struct_assembly_gen.assembly_id')
          if (id !== undefined && id !== '') {
            addChains(ensure(id), value('_pdbx_struct_assembly_gen.asym_id_list'))
          }
        }
      }
      i = cursor - 1
      continue
    }
    const pair = /^(_pdbx_struct_assembly(?:_gen)?\.[^\s]+)\s+(.+)$/u.exec(line)
    if (pair === null) continue
    const tag = pair[1]!
    const value = clean(unquote(pair[2]!.trim()))
    if (value === '') continue
    if (tag === '_pdbx_struct_assembly.id') {
      singleAssemblyId = value
      ensure(value)
      continue
    }
    if (tag.startsWith('_pdbx_struct_assembly.')) {
      if (singleAssemblyId === undefined) continue
      setDetails(
        ensure(singleAssemblyId),
        tag === '_pdbx_struct_assembly.details' ? value : undefined,
        tag === '_pdbx_struct_assembly.oligomeric_details' ? value : undefined,
      )
      continue
    }
    if (tag === '_pdbx_struct_assembly_gen.assembly_id') {
      singleGenId = value
      ensure(value)
      continue
    }
    if (tag === '_pdbx_struct_assembly_gen.asym_id_list' && singleGenId !== undefined) {
      addChains(ensure(singleGenId), value)
    }
  }

  return order.map(id => {
    const draft = byId.get(id)!
    return {
      id,
      ...(draft.details === undefined ? {} : { details: draft.details }),
      ...(draft.oligomeric === undefined ? {} : { oligomeric: draft.oligomeric }),
      chains: [...draft.chains],
    }
  })
}

function clean(value: string | undefined): string {
  if (value === undefined || value === '?' || value === '.') return ''
  return value
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === "'" || first === '"') && last === first) return value.slice(1, -1)
  }
  return value
}

function tokenize(line: string): string[] {
  const values: string[] = []
  let index = 0
  while (index < line.length) {
    while (index < line.length && /\s/u.test(line[index]!)) index += 1
    if (index >= line.length) break
    const char = line[index]!
    if (char === "'" || char === '"') {
      index += 1
      let value = ''
      while (index < line.length) {
        if (line[index] === char && (index + 1 >= line.length || /\s/u.test(line[index + 1]!))) {
          index += 1
          break
        }
        value += line[index]
        index += 1
      }
      values.push(value)
    } else {
      let value = ''
      while (index < line.length && !/\s/u.test(line[index]!)) {
        value += line[index]
        index += 1
      }
      values.push(value)
    }
  }
  return values
}
