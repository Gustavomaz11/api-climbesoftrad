import { Injectable } from '@nestjs/common'
import archiver from 'archiver'
import { createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

@Injectable()
export class RouterZipService {
  async build(directory: string, unitId: string, files: { template: Buffer; payload: Buffer; profile: Buffer }) {
    const filename = `Router-${unitId}.zip`
    const archive = archiver('zip', { store: true })
    archive.on('warning', error => archive.destroy(error))
    const writing = pipeline(archive, createWriteStream(join(directory, filename), { mode: 0o600 }))
    // A release can change during a download. Archive exactly the bytes covered by the signed unit profile.
    archive.append(files.template, { name: 'ClimbeSoftRadRouterSetup.exe' })
    archive.append(files.payload, { name: 'router.payload.zip' })
    archive.append(files.profile, { name: 'router.profile.json' })
    const instructions = [
      'ClimbeSoftRad Router', '',
      '1. Extraia todos os arquivos deste ZIP para uma pasta.',
      '2. Abra ClimbeSoftRadRouterSetup.exe.',
      '3. Confira a unidade, selecione a pasta de exames e clique em Instalar Router.', '',
      'O Router inicia quando o usuário entra no Windows e permanece na bandeja. Os DICOMs originais ficam na pasta.',
      'Para reinstalar, baixe um novo pacote pela Gestão. A autorização vale por sete dias e um computador.',
      'Para desinstalar, use Configurações > Aplicativos do Windows. A fila local é preservada.', '',
    ].join('\r\n')
    archive.append(Buffer.from(instructions), { name: 'LEIA-ME.txt' })
    await Promise.all([archive.finalize(), writing])
    return filename
  }
}
