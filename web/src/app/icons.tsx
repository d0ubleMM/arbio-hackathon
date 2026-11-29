import type { ReactNode, SVGProps } from 'react'

type IconProps = SVGProps<SVGSVGElement> & { size?: number }

function Svg({ size = 22, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>
      {children}
    </svg>
  )
}

export const IconMic = (p: IconProps) => (
  <Svg {...p}>
    <rect x="9" y="3" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
  </Svg>
)
export const IconCamera = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7h2l1.4-2h6.2L16.5 7h2A1.5 1.5 0 0 1 20 8.5v9A1.5 1.5 0 0 1 18.5 19h-13A1.5 1.5 0 0 1 4 17.5z" />
    <circle cx="12" cy="13" r="3.4" />
  </Svg>
)
export const IconVideo = (p: IconProps) => (
  <Svg {...p}>
    <rect x="3" y="6" width="13" height="12" rx="2" />
    <path d="m16 10.5 5-3v9l-5-3z" />
  </Svg>
)
export const IconPhone = (p: IconProps) => (
  <Svg {...p}>
    <path d="M7.8 3.3 10 7.9l-2.3 2.2a15.2 15.2 0 0 0 6.2 6.2l2.2-2.3 4.6 2.2v2.6a2 2 0 0 1-2.2 2C10.4 20 4 13.6 3.2 5.5a2 2 0 0 1 2-2.2z" />
  </Svg>
)
export const IconLive = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="2.2" />
    <path d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 8.2a5.4 5.4 0 0 1 0 7.6M5.4 5.4a9.3 9.3 0 0 0 0 13.2M18.6 5.4a9.3 9.3 0 0 1 0 13.2" />
  </Svg>
)
export const IconSend = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4.5 12h13M12.5 6l6 6-6 6" />
  </Svg>
)
export const IconCheck = (p: IconProps) => (
  <Svg {...p}>
    <path d="m5 12.5 4.2 4.2L19 7" />
  </Svg>
)
export const IconClose = (p: IconProps) => (
  <Svg {...p}>
    <path d="M6 6l12 12M18 6 6 18" />
  </Svg>
)
export const IconPerson = (p: IconProps) => (
  <Svg {...p}>
    <circle cx="12" cy="8" r="3.6" />
    <path d="M4.8 20a7.2 7.2 0 0 1 14.4 0" />
  </Svg>
)
export const IconSpark = (p: IconProps) => (
  <Svg {...p}>
    <path d="M12 3.5l1.9 5.2 5.2 1.9-5.2 1.9L12 17.7l-1.9-5.2-5.2-1.9 5.2-1.9z" />
  </Svg>
)
export const IconArrowLeft = (p: IconProps) => (
  <Svg {...p}>
    <path d="M19 12H6M11 6l-6 6 6 6" />
  </Svg>
)
export const IconChevron = (p: IconProps) => (
  <Svg {...p}>
    <path d="m9 6 6 6-6 6" />
  </Svg>
)
export const IconHome = (p: IconProps) => (
  <Svg {...p}>
    <path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-6h-5v6H5a1 1 0 0 1-1-1z" />
  </Svg>
)

export const IconInbox = (p: IconProps) => (
  <Svg {...p}><path d="M3 13.5 6 5h12l3 8.5V19H3v-5.5Z"/><path d="M3 13h5l1.5 3h5l1.5-3h5"/></Svg>
)
export const IconChat = (p: IconProps) => (
  <Svg {...p}><path d="M20.5 11.5a8 8 0 0 1-8.5 8 10 10 0 0 1-3.6-.7L4 20l1.1-4.1A7.4 7.4 0 0 1 3.5 11.5a8.5 8.5 0 0 1 17 0Z"/><path d="M8.5 10.3h7M8.5 13.6h4.5"/></Svg>
)
export const IconTickets = (p: IconProps) => (
  <Svg {...p}><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8 5v14m4-9h5m-5 4h3"/></Svg>
)
export const IconHandbook = (p: IconProps) => (
  <Svg {...p}><path d="M4 4.5h6a3 3 0 0 1 2 1 3 3 0 0 1 2-1h6v14h-6a3 3 0 0 0-2 1 3 3 0 0 0-2-1H4zM12 5.5v14"/></Svg>
)
export const IconPartners = (p: IconProps) => (
  <Svg {...p}><circle cx="9" cy="8" r="3"/><path d="M3 19v-1a6 6 0 0 1 12 0v1m1-13a3 3 0 0 1 0 5.8M21 19v-1a5 5 0 0 0-3-4.6"/></Svg>
)
export const IconChart = (p: IconProps) => (
  <Svg {...p}><path d="M4 4v16h17M8 15v-4m5 4V6m5 9V9"/></Svg>
)
export const IconExit = (p: IconProps) => (
  <Svg {...p}><path d="M10 4H5v16h5m-1-8h12m-4-4 4 4-4 4"/></Svg>
)
export const IconMenu = (p: IconProps) => (
  <Svg {...p}><path d="M4 7h16M4 12h16M4 17h16"/></Svg>
)
export const IconTools = (p: IconProps) => (
  <Svg {...p}><path d="m14 6 3 3 3-3a5 5 0 0 1-6.8 6.4L6.6 19a2 2 0 0 1-2.8-2.8l6.6-6.6A5 5 0 0 1 16 3.7Z"/></Svg>
)
