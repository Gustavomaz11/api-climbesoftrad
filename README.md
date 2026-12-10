# API ClimbeSoftRad

API NestJS com PostgreSQL para cadastro de unidades e médicos, recepção de estudos DICOM, laudos e devolução ao hospital.

## Envio automático de DICOM no Windows

1. Execute **ClimbeSoftRad-Envio-DICOM-x64.msi** no computador que recebe os exames. O instalador abre a configuração para o usuário atual do Windows.
2. Entre com uma conta da Gestão com permissão para gerenciar origens DICOM. Selecione a unidade na lista retornada pela API, escolha a pasta de entrada e clique em **Ativar envio automático**.
3. No Portal Hospital, abra **Para conferir** na unidade escolhida. Os estudos aparecem após a validação dos arquivos. A equipe do hospital decide quando encaminhar o exame para laudo.

O aplicativo reconhece DICOM Part 10 pelo conteúdo, inclusive arquivos sem extensão, e percorre as subpastas. Ele também lê arquivos DICOM dentro de ZIPs. A fila aguarda a estabilização da cópia, retoma os envios após interrupções e preserva os originais. Fechar a janela mantém o monitor na bandeja. Ele volta a funcionar quando o usuário entra no Windows. O menu Iniciar permite consultar os totais e alterar a pasta.

A instalação inclui o agente e o Node para Windows x64. A credencial da origem fica protegida pelo Windows para o usuário atual. O endereço da API e a origem HTTPS autorizada da Gestão estão em [App.config](windows/router-desktop/App.config).

Se houver falhas, o monitor consulta as sessões existentes e mostra a contagem por motivo. Quando a API informa uma falha operacional, a TI pode corrigir o serviço e usar **Reprocessar na API** com uma conta do hospital autorizada a gerenciar a validação. O servidor verifica novamente os arquivos que já recebeu. A confirmação aparece no monitor quando o estudo chega à área do hospital.

### Gerar o instalador

Em Windows x64 com .NET Framework 4.8, execute o comando abaixo na raiz do projeto, informando as pastas extraídas da distribuição oficial do Node 24 x64 e dos binários WiX 3.14.1. O script instala as dependências do agente pelo arquivo de lock e grava o MSI em `instalavel\desktop`. [Node.js 24](https://nodejs.org/dist/latest-v24.x/) · [WiX 3.14.1](https://github.com/wixtoolset/wix3/releases/tag/wix3141rtm)

~~~powershell
.\windows\router-desktop\build.ps1 -NodeHome C:\ferramentas\node24 -WixBin C:\ferramentas\wix314
~~~

## Executar a API

O serviço está em `backend`. O arquivo `render.yaml` descreve a API e o PostgreSQL no Render; a criação dos recursos pagos requer confirmação do responsável. Instruções: [deploy no Render](docs/deploy-render.md).

```powershell
cd backend
npm ci
npm run keys:generate
# Configure seu .env a partir de .env.example.
npm run migration:run
npm start
```

O repositório não inclui chaves privadas, `.env`, banco de dados nem arquivos de pacientes. Os fronts, o PACS/visualizador e o gerador Windows do Router são componentes separados da publicação desta API.
