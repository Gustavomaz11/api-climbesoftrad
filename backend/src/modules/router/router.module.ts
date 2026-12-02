import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'
import { AuthSessionEntity } from '../../database/entities/auth-session.entity'
import { AuthModule } from '../auth/auth.module'
import { CompanyAccessModule } from '../companies/company-access.module'
import { RouterInstallerController, RouterActivationController } from './router.controller'
import { RouterInstallerService } from './router-installer.service'
import { RouterConnectionsService } from './router-connections.service'
import { RouterActivationService } from './router-activation.service'
import { RouterCryptoService } from './router-crypto.service'
import { RouterMsiService } from './router-msi.service'
import { RouterZipService } from './router-zip.service'
import { RouterSetupController, RouterSetupUnitsController } from './router-setup.controller'
import { RouterSetupService } from './router-setup.service'

@Module({ imports: [AuthModule, CompanyAccessModule, TypeOrmModule.forFeature([AuthSessionEntity])], controllers: [RouterInstallerController, RouterActivationController, RouterSetupController, RouterSetupUnitsController],
  providers: [RouterInstallerService, RouterConnectionsService, RouterActivationService, RouterCryptoService, RouterMsiService, RouterZipService, RouterSetupService],
  exports: [RouterInstallerService, RouterConnectionsService] })
export class RouterModule {}
