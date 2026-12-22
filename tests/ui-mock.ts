import type { BoardState } from '../components/types'
import { defaults, type Job, type Packet, type Profile, type Settings } from '../core/types'

export function createSyntheticBoardState(nowMs = Date.now()): BoardState {
  const isoAgo = (hours: number) => new Date(nowMs - hours * 3_600_000).toISOString()
  const isoAhead = (hours: number) => new Date(nowMs + hours * 3_600_000).toISOString()

  const jobs: Job[] = [
    {
      id: 'job-1',
      title: 'Software engineering intern',
      company: 'Willow Labs',
      url: 'https://example.org/jobs/willow-swe',
      source: 'Greenhouse',
      location: 'Toronto, ON',
      mode: 'Remote',
      pay: 42,
      currency: 'CAD',
      period: 'hour',
      term: 'Summer 2027',
      level: 'Intern',
      employment: 'Internship',
      posted: isoAgo(5),
      score: 91,
      reasons: ['TypeScript match', 'Remote Canada', 'Pay above target'],
      description:
        'Join the developer tools group to build local-first TypeScript utilities, write automated integration tests, and review packet workflows with product engineers.',
    },
    {
      id: 'job-2',
      title: 'Backend platform engineer',
      company: 'Cedar Systems',
      url: 'https://example.org/jobs/cedar-backend',
      source: 'Ashby',
      location: 'New York, NY',
      mode: 'Hybrid',
      pay: 138000,
      currency: 'USD',
      period: 'year',
      term: 'Full-time',
      level: 'Junior',
      employment: 'Full-time',
      posted: isoAgo(28),
      score: 84,
      coverRequired: true,
      questions: ['Why Cedar Systems?'],
      reasons: ['Node.js experience', 'SQLite familiarity'],
      description:
        'Design reliable worker queues and HTTP APIs for distributed scheduling services used by internal operations teams.',
    },
    {
      id: 'job-3',
      title: 'Research tools developer',
      company: 'Pine Analytics',
      url: 'https://example.org/jobs/pine-research',
      source: 'Lever',
      location: 'Vancouver, BC',
      mode: 'On-site',
      posted: isoAgo(74),
      score: 68,
      reasons: ['Data pipeline fit'],
      // Intentionally omit description to verify honest missing state
    },
    {
      id: 'job-4',
      title: 'Frontend systems intern',
      company: 'Alder Robotics',
      url: 'https://example.org/jobs/alder-fe',
      source: 'Direct feed',
      location: 'Boston, MA',
      mode: 'Hybrid',
      pay: 38,
      currency: 'USD',
      period: 'hour',
      term: 'Fall 2027',
      level: 'Intern',
      employment: 'Co-op',
      posted: isoAgo(12),
      closed: true,
      score: 77,
      reasons: ['React accessibility'],
      description: 'Build accessible operator dashboards for simulation runs and fleet diagnostics.',
    },
  ]

  const samplePacket: Packet = {
    id: 'pkt-willow-1',
    jobId: 'job-1',
    text: 'Willow Labs: Software engineering intern\n\nVerified summary:\n- Built a TypeScript validation library for student coursework.\n- Maintained automated test suites using node:test and Playwright.',
    factIds: ['f1', 'f2'],
    answers: {
      'Work authorization': 'Authorized to work in Canada without sponsorship.',
    },
    files: [
      { name: 'synthetic-resume.pdf', url: '/api/files/pkt-willow-1/synthetic-resume.pdf' },
      { name: 'synthetic-cover.docx', url: '/api/files/pkt-willow-1/synthetic-cover.docx' },
    ],
    warnings: [],
  }

  return {
    settings: {
      ...defaults,
      filters: {
        query: 'TypeScript backend or tools',
        families: ['Software engineering'],
        levels: ['Intern', 'Junior'],
        employment: ['Internship', 'Full-time'],
        modes: ['Remote', 'Hybrid'],
        locations: ['Toronto', 'New York'],
        region: 'North America',
        minPay: 30,
        currency: 'USD',
        period: 'hour',
        allowUnknown: true,
        strict: false,
        term: 'Summer 2027',
        blocked: ['unpaid'],
        minScore: 60,
        maxDays: 30,
      },
      feeds: ['https://feeds.example.org/engineering.json'],
      intervalMinutes: 60,
      paused: false,
      live: false,
      autoApply: false,
      dailyCap: 5,
      provider: 'mock',
      monthlyUSD: 15,
      cover: true,
      cv: true,
      label: 'Jobs/Alerts',
      lookbackDays: 14,
    },
    profile: {
      facts: [
        {
          id: 'f1',
          text: 'Built a TypeScript validation library for student coursework.',
          source: 'synthetic-resume.pdf',
          verified: true,
        },
        {
          id: 'f2',
          text: 'Maintained automated test suites using node:test and Playwright.',
          source: 'synthetic-notes.txt',
          verified: true,
        },
        {
          id: 'f3',
          text: 'Graduation listed as May 2027 in resume draft.',
          source: 'synthetic-resume.pdf',
          verified: false,
          conflict: 'Transcript draft lists August 2027.',
        },
      ],
      answers: {
        'Work authorization': 'Authorized to work in Canada without sponsorship.',
        'Start date': 'May 10, 2027',
      },
      files: [
        {
          id: 'file-1',
          name: 'synthetic-resume.pdf',
          preview: 'Candidate Example\nB.Sc. Computer Science (expected 2027)\nProjects: TypeScript validation library.',
        },
        {
          id: 'file-2',
          name: 'scanned-transcript.png',
          preview: '',
          error: 'Could not extract readable text from image file.',
        },
      ],
    },
    jobs,
    applications: [
      {
        id: 'app-1',
        job: jobs[0],
        status: 'Interview',
        updated: isoAgo(3),
        receipt: 'RCPT-48192',
        packet: samplePacket,
        events: [
          { at: isoAgo(24), text: 'Packet prepared in dry-run review.' },
          { at: isoAgo(22), text: 'Application queued with receipt RCPT-48192.' },
          {
            at: isoAgo(3),
            text: 'Recruiter invited you to a 30-minute technical screen.',
            emailUrl: 'https://mail.google.com/mail/u/0/#inbox/synthetic-thread-1',
          },
        ],
      },
      {
        id: 'app-2',
        job: jobs[1],
        status: 'Applied',
        updated: isoAgo(48),
        receipt: 'RCPT-47910',
        events: [
          { at: isoAgo(48), text: 'Application recorded manually.' },
        ],
      },
    ],
    attention: [
      {
        id: 'att-1',
        title: 'Assessment deadline · Willow Labs',
        detail: 'Action due before the calendar hold expires.',
        action: 'deadline',
        due: isoAhead(18),
        url: 'https://example.org/calendar/slot-1',
        applicationId: 'app-1',
        options: ['done'],
      },
      {
        id: 'att-2',
        title: 'Uncertain submission · Cedar Systems',
        detail: 'Submission timed out. Verify whether the employer received it before retrying.',
        action: 'reconcile_submission',
        applicationId: 'app-2',
        url: 'https://example.org/jobs/cedar-backend',
        options: ['confirm_submitted', 'retry_safe', 'mark_failed'],
      },
      {
        id: 'att-3',
        title: 'Manual handoff · Pine Analytics',
        detail: 'Prepared packet is ready for manual form submission.',
        action: 'manual_handoff',
        url: 'https://example.org/jobs/pine-research',
        options: ['mark_applied', 'dismiss'],
      },
      {
        id: 'att-4',
        title: 'Ambiguous alert match · Interview update',
        detail: 'Choose the matching application or ignore.',
        action: 'review_match',
        url: 'https://mail.google.com/mail/u/0/#inbox/synthetic-thread-2',
        options: ['app-1', 'app-2', 'ignore'],
      },
    ],
    saved: ['job-1'],
    nextScan: isoAhead(0.6),
    scanning: false,
    lastScan: isoAgo(0.4),
    gmail: {
      connected: true,
      email: 'candidate@example.org',
      lastSync: isoAgo(0.5),
      label: 'Jobs/Alerts',
    },
    usage: {
      spent: 1.42,
      reserved: 0.25,
      limit: 15,
    },
  }
}

export function createMockBoardHandler(initial?: BoardState) {
  let state: BoardState = initial ?? createSyntheticBoardState()

  return (body: Record<string, unknown>): { status: number; json: unknown } => {
    const action = String(body.action ?? '')
    switch (action) {
      case 'state':
        return { status: 200, json: state }
      case 'settings': {
        if (body.settings && typeof body.settings === 'object') {
          state = { ...state, settings: body.settings as Settings }
        }
        return { status: 200, json: { ok: true } }
      }
      case 'search': {
        const query = String(body.query ?? '').toLowerCase()
        const filters = (body.filters && typeof body.filters === 'object' ? body.filters : {}) as Record<string, unknown>
        const tokens = query.split(/\s+/).filter(Boolean)
        const matched = state.jobs.filter((job) => {
          if (tokens.length === 0) return true
          const hay = `${job.title} ${job.company} ${job.location} ${job.mode ?? ''}`.toLowerCase()
          return tokens.every((token) => hay.includes(token))
        })
        return {
          status: 200,
          json: {
            jobs: matched,
            filters: { ...filters, ...(query.includes('remote') ? { modes: ['Remote'] } : {}) },
            clarifications: query.includes('intern') ? ['Confirm whether you want Summer 2027 or Fall 2027 roles.'] : [],
          },
        }
      }
      case 'paste': {
        const url = String(body.url ?? '')
        if (!url) return { status: 400, json: { error: 'URL is required.' } }
        const job: Job = {
          id: `pasted-${state.jobs.length + 1}`,
          title: String(body.title || 'Pasted role'),
          company: String(body.company || 'Example Company'),
          url,
          source: 'pasted',
          location: 'Unspecified',
          description: body.description ? String(body.description) : undefined,
          posted: new Date().toISOString(),
        }
        state = { ...state, jobs: [job, ...state.jobs] }
        return { status: 200, json: job }
      }
      case 'preview': {
        const jobId = String(body.jobId ?? '')
        const job = state.jobs.find((item) => item.id === jobId)
        if (!job) return { status: 404, json: { error: 'Job not found.' } }
        const packet: Packet = {
          id: `pkt-${job.id}`,
          jobId: job.id,
          text: `${job.company}: ${job.title}\n\nPrepared from ${state.profile.facts.filter((f) => f.verified).length} verified facts.`,
          factIds: state.profile.facts.filter((f) => f.verified).map((f) => f.id),
          answers: { ...state.profile.answers },
          files: [
            { name: 'synthetic-resume.pdf', url: `/api/files/pkt-${job.id}/synthetic-resume.pdf` },
          ],
          warnings: job.coverRequired ? ['This posting requests a tailored cover letter.'] : [],
        }
        return { status: 200, json: packet }
      }
      case 'apply': {
        const jobId = String(body.jobId ?? '')
        const job = state.jobs.find((item) => item.id === jobId)
        if (!job) return { status: 404, json: { error: 'Job not found.' } }
        const app = {
          id: `app-${state.applications.length + 1}`,
          job,
          status: state.settings.live ? 'Applied' : 'Queued',
          updated: new Date().toISOString(),
          receipt: `RCPT-${50000 + state.applications.length}`,
          events: [{ at: new Date().toISOString(), text: state.settings.live ? 'Application submitted.' : 'Dry-run packet queued.' }],
        }
        state = { ...state, applications: [app, ...state.applications] }
        return { status: 200, json: { ok: true, id: app.id } }
      }
      case 'saveJob': {
        const jobId = String(body.jobId ?? '')
        const exists = state.saved.includes(jobId)
        state = {
          ...state,
          saved: exists ? state.saved.filter((id) => id !== jobId) : [...state.saved, jobId],
        }
        return { status: 200, json: { saved: !exists } }
      }
      case 'profile': {
        if (body.profile && typeof body.profile === 'object') {
          state = { ...state, profile: body.profile as Profile }
        }
        return { status: 200, json: { ok: true } }
      }
      case 'deleteFile': {
        const id = String(body.id ?? '')
        state = {
          ...state,
          profile: {
            ...state.profile,
            files: state.profile.files.filter((file) => file.id !== id),
          },
        }
        return { status: 200, json: { ok: true } }
      }
      case 'manual': {
        const job = body.job as Job
        const status = String(body.status ?? 'Applied')
        const date = String(body.date ?? new Date().toISOString())
        const app = {
          id: `manual-${state.applications.length + 1}`,
          job,
          status,
          updated: date,
          events: [{ at: date, text: 'Added manually.' }],
        }
        state = { ...state, applications: [app, ...state.applications] }
        return { status: 200, json: { ok: true } }
      }
      case 'correct': {
        const id = String(body.id ?? '')
        const status = String(body.status ?? '')
        state = {
          ...state,
          applications: state.applications.map((app) =>
            app.id === id
              ? {
                  ...app,
                  status,
                  updated: new Date().toISOString(),
                  events: [...app.events, { at: new Date().toISOString(), text: `Status corrected to ${status}.` }],
                }
              : app,
          ),
        }
        return { status: 200, json: { ok: true } }
      }
      case 'resolve': {
        const id = String(body.id ?? '')
        state = {
          ...state,
          attention: state.attention.filter((item) => item.id !== id),
        }
        return { status: 200, json: { ok: true } }
      }
      case 'sync': {
        state = {
          ...state,
          gmail: { ...state.gmail, lastSync: new Date().toISOString() },
        }
        return { status: 200, json: { ok: true } }
      }
      case 'disconnect': {
        state = {
          ...state,
          gmail: { connected: false },
        }
        return { status: 200, json: { ok: true } }
      }
      default:
        return { status: 400, json: { error: `Unknown action: ${action}` } }
    }
  }
}
