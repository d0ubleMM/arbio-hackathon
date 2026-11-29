/** Configure the dedicated Meta test number after WhatsApp's App Dashboard setup. */
import { pathToFileURL } from 'node:url'

export async function configureMetaTest(env, { apply = false, request = fetch } = {}) {
  const required = [
    'META_WA_APP_ID',
    'META_WA_ACCOUNT_ID',
    'META_WA_PHONE_ID',
    'META_WA_NUMBER',
    'META_WA_APP_SECRET',
    'META_WA_ACCESS_TOKEN',
  ]
  const missing = required.filter((key) => !env[key]?.trim())
  if (missing.length) throw Error('Missing settings: ' + missing.join(', '))
  const app = env.META_WA_APP_ID.trim(),
    account = env.META_WA_ACCOUNT_ID.trim(),
    phone = env.META_WA_PHONE_ID.trim()
  const version = env.META_WA_GRAPH_VERSION?.trim() || 'v27.0'
  const number = env.META_WA_NUMBER.trim().replace(/^\+/, '')
  if (
    ![app, account, phone].every((id) => /^[0-9]{5,30}$/.test(id)) ||
    !/^[1-9][0-9]{6,14}$/.test(number) ||
    !/^v[1-9][0-9]*[.]\d+$/.test(version)
  )
    throw Error('Invalid Meta application, account, number or Graph version')
  const token = env.META_WA_ACCESS_TOKEN.trim()
  const graph = async (path, body, bearer = token) => {
    const res = await request('https://graph.facebook.com/' + version + '/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const error = await res.json().catch(() => ({}))
      throw Error(
        'Meta Graph returned HTTP ' +
          res.status +
          (Number.isInteger(error?.error?.code) ? ' (code ' + error.error.code + ')' : ''),
      )
    }
    return res.json()
  }
  const debug = await graph(
    'debug_token?' + new URLSearchParams({ input_token: token }),
    undefined,
    app + '|' + env.META_WA_APP_SECRET.trim(),
  )
  if (debug.data?.is_valid !== true || debug.data.app_id !== app)
    throw Error('The access token does not belong to the configured Arbio test app or has expired')
  const inventory = await graph(account + '/phone_numbers?fields=id,display_phone_number&limit=100')
  if (
    !inventory.data?.some(
      (row) => row.id === phone && row.display_phone_number?.replace(/\D/g, '') === number,
    )
  )
    throw Error('The selected phone number and display number do not match this WhatsApp account')
  const subscriptions = () => graph(account + '/subscribed_apps?limit=100')
  const linked = (data) => data.data?.some((row) => row.whatsapp_business_api_data?.id === app) === true
  const readCalling = () => graph(phone + '/settings')
  const enabled = (data) =>
    data.calling?.status === 'ENABLED' && data.calling?.call_icon_visibility === 'DEFAULT'
  let subscribed = linked(await subscriptions()),
    calling = enabled(await readCalling())
  if (apply && !subscribed) {
    await graph(account + '/subscribed_apps', {})
    subscribed = linked(await subscriptions())
    if (!subscribed) throw Error('WhatsApp did not confirm the test app subscription')
  }
  if (apply && !calling) {
    await graph(phone + '/settings', { calling: { status: 'ENABLED', call_icon_visibility: 'DEFAULT' } })
    calling = enabled(await readCalling())
    if (!calling) throw Error('WhatsApp has not confirmed calling and the phone icon')
  }
  return { numberVerified: true, appSubscribed: subscribed, incomingCallingEnabled: calling }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  if (args.includes('--help'))
    console.log(
      'Load the dedicated test app credentials from its private environment. The default checks the account. --apply enables inbound calling and subscribes its WABA.',
    )
  else if (args.some((a) => a !== '--apply')) {
    console.error('Expected no arguments or --apply')
    process.exitCode = 1
  } else
    try {
      console.log(await configureMetaTest(process.env, { apply: args.includes('--apply') }))
    } catch (error) {
      console.error(error instanceof Error ? error.message : 'Meta activation failed')
      process.exitCode = 1
    }
}
