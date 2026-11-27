import { Injectable } from '@nestjs/common'
import archiver from 'archiver'
import { createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

@Injectable()
export class RouterZipService {
  async build(directory: string, base: string, unitId: string) {
    const filename = `Router-${unitId}.zip`
    const archive = archiver('zip', { store: true })
    archive.on('warning', error => archive.destroy(error))
    const writing = pipeline(archive, createWriteStream(join(directory, filename), { mode: 0o600 }))
    archive.file(join(base, 'ClimbeSoftRadRouterSetup.exe'), { name: 'ClimbeSoftRadRouterSetup.exe' })
    archive.file(join(base, 'router.payload.zip'), { name: 'router.payload.zip' })
    archive.file(join(directory, 'router.profile.json'), { name: 'router.profile.json' })
    archive.append(Buffer.from('ClimbeSoftRad Router\r\n\r\n1. Extraia todos os arquivos deste ZIP para uma pasta.\r\n2. Abra ClimbeSoftRadRouterSetup.exe.\r\n3. Confira a unidade, selecione a pasta de exames e clique em Instalar Router.\r\n\r\nO Router inicia com o Windows e permanece na bandeja. Nao apaga os DICOMs originais.\r\nPara reinstalar, baixe um novo pacote pela Gestao. A autorizacao vale por sete dias e um computador.\r\nPara desinstalar, use Configuracoes > Aplicativos do Windows. A fila local e preservada.\r\n'), { name: 'LEIA-ME.txt' })
    await Promise.all([archive.finalize(), writing])
    return filename
  }
}
