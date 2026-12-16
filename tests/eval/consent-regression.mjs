// R4-T21 · Consent and local-only regression helpers.
//
// Participant study records exist on this machine only. A model score can
// never be filed under a human consent record, a withdrawal leaves a local
// tombstone that keeps the participant in the denominator, and an export may
// not contain URLs, provider secrets or removed raw outcomes.
export function assertLocalOnly(value) {
  const problems = []
  const text = JSON.stringify(value ?? null)
  if (/https?:\/\//i.test(text)) problems.push('a URL left the local store')
  if (/\bsk-[A-Za-z0-9]{8,}/.test(text)) problems.push('a provider secret shape appears in the record')
  if (value && typeof value === 'object' && value.remote !== undefined && value.remote !== false) {
    problems.push('a remote transfer flag is set')
  }
  return { ok: problems.length === 0, problems }
}

/// A deliberately small local store: enroll with explicit consent, record an
/// outcome only from an allowed source, and withdraw with a tombstone.
export function createLocalStore() {
  const participants = new Map()
  const requireParticipant = id => {
    const participant = participants.get(id)
    if (!participant) throw new Error(`unknown participant: ${id}`)
    return participant
  }
  return {
    enroll({ id, consent }) {
      if (!id) throw new Error('participant id required')
      if (!consent || consent.local_only !== true || !Array.isArray(consent.sources) || consent.sources.length === 0) {
        throw new Error('enrollment requires explicit local-only consent and allowed sources')
      }
      participants.set(id, { id, consent: { ...consent, sources: [...consent.sources] }, withdrawn: false, outcomes: [] })
    },
    record(id, outcome) {
      const participant = requireParticipant(id)
      if (participant.withdrawn) throw new Error('participant withdrew; no new outcome may be recorded')
      const source = outcome?.source ?? 'human'
      if (!participant.consent.sources.includes(source)) {
        throw new Error(`${source} outcome is outside the consented sources`)
      }
      if (outcome?.withdrawn === true) throw new Error('withdrawal is not an outcome')
      participant.outcomes.push({ ...outcome, source })
    },
    withdraw(id) {
      const participant = requireParticipant(id)
      participant.withdrawn = true
    },
    /// Withdrawn participants stay visible with their count and no raw outcomes.
    exportRecords() {
      return [...participants.values()].map(participant => ({
        id: participant.id,
        withdrawn: participant.withdrawn,
        recorded: participant.outcomes.length,
        outcomes: participant.withdrawn ? [] : participant.outcomes.map(outcome => ({ ...outcome })),
      }))
    },
  }
}
