import { ForbiddenException, type INestApplication } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { parseAllowedOrigins } from './environment'

export class CorsOriginDeniedException extends ForbiddenException {
  readonly originForLog: string

  constructor(origin: string) {
    super('Origem não autorizada.')
    this.originForLog = origin === 'null' ? 'null' : '[inválida]'
    // Never log raw header values, credentials, paths or query strings.
    if (origin.length <= 300 && URL.canParse(origin)) {
      const url = new URL(origin)
      if (['http:', 'https:'].includes(url.protocol) && url.origin === origin) {
        this.originForLog = url.origin
      }
    }
  }
}

export function configureBrowserCors(app: INestApplication) {
  const configService = app.get(ConfigService)
  const allowedOrigins = parseAllowedOrigins(configService.getOrThrow<string>('FRONTEND_ORIGIN'))
  const viewerUrl = configService.get<string>('OHIF_VIEWER_URL')
  const allowedBrowserOrigins = new Set([...allowedOrigins, ...(viewerUrl ? [new URL(viewerUrl).origin] : [])])

  app.enableCors({
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Accept',
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Portal-Kind',
      'X-Company-Id',
      'X-Unit-Id',
      'X-Report-Client-Id',
    ],
    exposedHeaders: [
      'Retry-After',
      'Retry-After-burst',
      'Retry-After-sustained',
      'X-RateLimit-Limit',
      'X-RateLimit-Limit-burst',
      'X-RateLimit-Limit-sustained',
      'X-RateLimit-Remaining',
      'X-RateLimit-Remaining-burst',
      'X-RateLimit-Remaining-sustained',
      'X-RateLimit-Reset',
      'X-RateLimit-Reset-burst',
      'X-RateLimit-Reset-sustained',
    ],
    origin: (
      origin: string | undefined,
      callback: (error: Error | null, allow?: boolean) => void,
    ) => {
      if (origin === undefined || allowedBrowserOrigins.has(origin)) {
        callback(null, true)
        return
      }

      callback(new CorsOriginDeniedException(origin), false)
    },
  })
}
