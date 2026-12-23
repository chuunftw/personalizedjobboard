export function local(request: Request) {
  const host = request.headers.get('host') || ''
  const origin = request.headers.get('origin')
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)
    && (!origin || origin === 'http://' + host)
    && (request.method !== 'POST' || !!origin)
    && request.headers.get('sec-fetch-site') !== 'cross-site'
}