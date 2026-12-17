import { dicomDownloadName, dicomDisposition } from './dicom-download-name'

describe('DICOM download filenames', () => {
  it('uses the patient name without changing the file extension', () => {
    expect(dicomDisposition('Gustavo Machado Trindade', 'zip')).toBe('attachment; filename="GUSTAVO_MACHADO_TRINDADE.zip"')
    expect(dicomDownloadName('  Gustavo^^Machado   Trindade  ', 'dcm')).toBe('GUSTAVO_MACHADO_TRINDADE.dcm')
    expect(dicomDownloadName('Ana Maria', 'dicom')).toBe('ANA_MARIA.dicom')
  })

  it('preserves accents through the UTF-8 filename and supplies an ASCII fallback', () => {
    expect(dicomDisposition('João da Conceição', 'zip')).toBe(
      `attachment; filename="JOAO_DA_CONCEICAO.zip"; filename*=UTF-8''JO%C3%83O_DA_CONCEI%C3%87%C3%83O.zip`,
    )
  })

  it('keeps unsafe characters, empty names and overlong paths out of the download', () => {
    expect(dicomDisposition('../Ana\r\n" / Silva', 'zip')).toBe('attachment; filename="ANA_SILVA.zip"')
    expect(dicomDownloadName(undefined, 'zip')).toBe('ESTUDO_DICOM.zip')
    expect(dicomDownloadName('^^^', 'dcm')).toBe('ESTUDO_DICOM.dcm')
    expect(dicomDownloadName('con', 'zip')).toBe('_CON.zip')
    expect(Buffer.byteLength(dicomDownloadName('张'.repeat(120), 'zip'))).toBeLessThanOrEqual(255)
  })
})
