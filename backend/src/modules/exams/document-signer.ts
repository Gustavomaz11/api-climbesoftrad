import { ConflictException, ForbiddenException } from '@nestjs/common'
import type { EntityManager } from 'typeorm'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { registeredCrmForState, registryAllowsState, type PhysicianRegistryProfile } from '../physicians/physician-registry.policy'
import type { PhysicianSignatureImage } from '../physicians/physician-signature.contract'

interface SigningPhysician {
  name: string
  crm: string
  specialty: string
  signature_image: PhysicianSignatureImage | null
  registry_profile: PhysicianRegistryProfile | null
  uf: string | null
  unit: string
}

export async function requireDocumentSigner(
  manager: EntityManager, context: CompanyAccessContext, unitId: string, signatureId: string,
) {
  if (context.role !== 'DOCTOR') throw new ForbiddenException('Somente médicos podem assinar documentos.')
  // Hold the same profile version until the document is saved, even if the physician replaces the image.
  const [physician] = await manager.query<SigningPhysician[]>(`
    SELECT p.name, p.crm, p.signature_image, p.registry_profile, s.name AS specialty, u.uf, u.name AS unit
    FROM physicians p
    JOIN auth_users a ON a.id=p.user_id AND a.status='ACTIVE' AND a.role='DOCTOR'
    JOIN medical_specialties s ON s.id=p.specialty_id
    JOIN hospital_units u ON u.id=$2 AND u.active
    WHERE p.user_id=$1 FOR SHARE OF p`, [context.userId, unitId])
  if (!physician || !registryAllowsState(physician.registry_profile, physician.uf))
    throw new ForbiddenException('Médico sem cadastro ou inscrição regular para esta unidade.')
  if (!physician.signature_image)
    throw new ForbiddenException('Cadastre a imagem da sua assinatura antes de assinar.')
  if (physician.signature_image.id !== signatureId)
    throw new ConflictException('Sua assinatura foi atualizada. Confira a imagem atual antes de assinar.')
  return {
    name: physician.name,
    crm: registeredCrmForState(physician.registry_profile, physician.uf, physician.crm),
    specialty: physician.specialty,
    unit: physician.unit,
    image: physician.signature_image,
  }
}
