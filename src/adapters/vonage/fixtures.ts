/**
 * Webhook payloads from the official documentation, used by the tests.
 *
 * Source: the OpenAPI document behind https://developer.vonage.com/en/api/messages (Messages API 1.22.0,
 * webhooks "inbound-message" and "message-status"). Each payload below is the example the reference shows
 * for that message type, i.e. the `example` values of the schema put together; `inboundReplyFromGuide` is
 * copied from https://developer.vonage.com/en/messages/guides/working-with-whatsapp-interactive-messages .
 * The numbers are the documentation's reserved example numbers, not real ones.
 */

/** Fields every inbound WhatsApp message carries in the reference example. */
const inboundWhatsAppCommon = {
  to: '447700900000',
  from: '447700900001',
  message_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',
  timestamp: '2025-02-03T12:14:25Z',
  profile: { name: 'Jane Smith', username: 'janesmith123' },
  channel: 'whatsapp',
  context_status: 'available',
  context: { message_uuid: 'a1b2c3d4a1b2c3d4', message_from: '447700900001' },
  provider_message: 'Message delivered',
  whatsapp: {
    sender: {
      user_id: 'US.13491208655302741918',
      parent_user_id: 'US.ENT.11815799212886844830',
      wa_id: '447700900000',
    },
    referral: {
      body: 'Check out our new product offering',
      headline: 'New Products!',
      source_id: '212731241638144',
      source_type: 'post',
      source_url: 'https://fb.me/2ZulEu42P',
      media_type: 'image',
      image_url: 'https://example.com/image.jpg',
      video_url: 'https://example.com/video.mp4',
      thumbnail_url: 'https://example.com/thumbnail.jpg',
      ctwa_clid: '1234567890',
    },
  },
} as const

export const inboundText = { ...inboundWhatsAppCommon, message_type: 'text', text: 'Hello from Vonage!' }

export const inboundImage = {
  ...inboundWhatsAppCommon,
  message_type: 'image',
  image: { url: 'https://example.com/image.jpg', name: 'image.jpg' },
}

export const inboundAudio = {
  ...inboundWhatsAppCommon,
  message_type: 'audio',
  audio: { url: 'https://example.com/audio.mp3', name: 'audio.mp3' },
}

export const inboundVideo = {
  ...inboundWhatsAppCommon,
  message_type: 'video',
  video: { url: 'https://example.com/video.mp4', name: 'video.mp4' },
}

export const inboundFile = {
  ...inboundWhatsAppCommon,
  message_type: 'file',
  file: { url: 'https://example.com/file.pdf', name: 'file.pdf' },
}

export const inboundLocation = {
  ...inboundWhatsAppCommon,
  message_type: 'location',
  location: {
    lat: 40.34772,
    long: -74.18847,
    name: 'Vonage headquaters',
    address: '23 Main St, Holmdel, NJ 07733, USA',
    url: 'https://www.vonage.com/',
  },
}

export const inboundContacts = {
  ...inboundWhatsAppCommon,
  message_type: 'contacts',
  contacts: [
    {
      addresses: [{ street: '23 Main St', type: 'home', city: 'Holmdel', state: 'NJ', postal_code: '07733', country: 'US', country_code: '1' }],
      birthday: '2017-01-03',
      emails: [{ email: 'bob@example.com', type: 'home' }],
      name: { formatted_name: 'Bob Smith', first_name: 'Bob', last_name: 'Smith', middle_name: 'John', prefix: 'Mr', suffix: 'Jr' },
      phones: [{ phone: '16127779311', type: 'home' }],
      urls: [{ url: 'https://example.com', type: 'home' }],
      origin: 'contact_request',
    },
  ],
}

/** Interactive reply (button or list row). */
export const inboundReply = {
  ...inboundWhatsAppCommon,
  message_type: 'reply',
  reply: { id: 'reply_option_1', title: '9am', description: 'Select 9am appointment time' },
}

/** A Flows button: the payload is an object, not an id. */
export const inboundButtonFlow = {
  ...inboundWhatsAppCommon,
  message_type: 'button',
  button: {
    payload: { flow_token: '<FLOW_TOKEN>', optional_param1: '<value1>', optional_param2: '<value2>' },
    text: 'sent',
    subtype: 'flow',
  },
}

export const inboundOrder = {
  ...inboundWhatsAppCommon,
  message_type: 'order',
  order: {
    catalog_id: '2806150799683508',
    product_items: [{ product_retailer_id: 'pk1v7rudbg', quantity: '1', item_price: '9.99', currency: 'USD' }],
  },
}

export const inboundSticker = {
  ...inboundWhatsAppCommon,
  message_type: 'sticker',
  sticker: { url: 'https://api.nexmo.com/v3/media/1b456509-974c-458b-aafa-45fc48a4d976' },
}

export const inboundReaction = {
  ...inboundWhatsAppCommon,
  message_type: 'reaction',
  reaction: { action: 'react', emoji: '😀' },
}

export const inboundUnsupported = { ...inboundWhatsAppCommon, message_type: 'unsupported' }

/** "If the user selects the first option, you would subsequently receive something like this". */
export const inboundReplyFromGuide = {
  to: 'YOUR_WABA_NUMBER',
  from: 'USERS_NUMBER',
  channel: 'whatsapp',
  message_uuid: '00000000-0000-0000-0000-000000000000',
  timestamp: '2021-08-10T00:00:00Z',
  message_type: 'reply',
  reply: { id: 'slot-1', title: '15:00' },
}

export const inboundSms = {
  to: '447700900000',
  from: '447700900001',
  message_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',
  timestamp: '2025-02-03T12:14:25Z',
  usage: { currency: 'EUR', price: '0.0033' },
  origin: { network_code: '12345' },
  channel: 'sms',
  text: 'Hello from Vonage!',
  sms: { num_messages: '2', keyword: 'Hello' },
}

export const statusWhatsApp = {
  to: '447700900000',
  from: '447700900001',
  message_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',
  timestamp: '2025-02-03T12:14:25Z',
  client_ref: 'abc123',
  status: 'read',
  workflow: { workflow_id: '3TcNjguHxr2vcCZ9Ddsnq6tw8yQUpZ9rMHv9QXSxLan5ibMxqSzLdx9', items_number: '1', items_total: '2' },
  error: {
    type: 'https://developer.vonage.com/api-errors',
    title: 'An error occurred',
    detail: 'More details about what went wrong',
    instance: 'bf0ca0bf927b3b52e3cb03217e1a1ddf',
  },
  profile: { name: 'Jane Smith', username: 'janesmith123' },
  usage: { currency: 'EUR', price: '0.0033' },
  channel: 'whatsapp',
  whatsapp: {
    waba_id: '0000000000',
    pricing: { type: 'regular', pricing_model: 'CBP', category: 'service' },
    conversation: { id: '1234567890', origin: { type: 'marketing' } },
    recipient: { user_id: 'US.13491208655302741918', parent_user_id: 'US.ENT.11815799212886844830', wa_id: '447700900000' },
  },
}

export const statusSms = {
  to: '447700900000',
  from: '447700900001',
  message_uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-0123456789ab',
  timestamp: '2025-02-03T12:14:25Z',
  client_ref: 'abc123',
  status: 'submitted',
  usage: { currency: 'EUR', price: '0.0033' },
  destination: { network_code: '12345' },
  channel: 'sms',
  sms: { count_total: '2', segments: [{ timestamp: '2025-02-03T12:14:25Z', status: 'submitted', error_code: '1230' }] },
}
