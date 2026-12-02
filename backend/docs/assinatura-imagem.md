# Validação da imagem da assinatura

Em 12/11/2026, `POST /api/v1/physicians/me/signature` retornava 500 no Render porque chamava a validação genérica de anexos, que na época exigia ClamAV. O log registrava `Varredura ainda não configurada.`. A assinatura passou a usar um processo específico de reconstrução de imagem.

## Processo específico

- Somente o próprio médico, após trocar a senha inicial, pode salvar a assinatura.
- PNG e JPEG de até 2 MB, com cabeçalho e formato real correspondentes ao MIME informado.
- Decodificação completa com limite de 16 milhões de pixels e tempo de processamento limitado.
- Recusa de imagens uniformes, invisíveis, truncadas, incompatíveis ou animadas, incluindo chunks de controle de APNG.
- Orientação automática, composição da transparência sobre fundo branco, remoção de margens uniformes e redução proporcional para até 1.000 × 320 pixels.
- Extração de pixels RGB e criação de um novo PNG exclusivamente a partir desses pixels, com até 256 KB. O arquivo original, seus metadados e os dados após o final da imagem não são armazenados.
- Persistência da imagem reconstruída, identificador, SHA-256 e data, com auditoria na mesma transação.

A imagem reconstruída entra no laudo como assinatura. A API valida o formato e a integridade dos anexos e DICOM nos respectivos fluxos de upload.

A reconstrução de imagens é uma das medidas de validação de conteúdo descritas pela [OWASP](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html#file-content-validation); não substitui a manutenção do decodificador nem garante a ausência de todas as vulnerabilidades de processamento. O decodificador permanece restrito a PNG/JPEG e aos limites acima.

## Verificação

O teste integrado percorre a troca de senha, a importação e a liberação do acesso, verificando a reconstrução da imagem. Também há testes de JPEG, PNG transparente, metadados e dados anexados, tipo forjado, truncamento, tamanho, pixels e animação. A suíte de uploads cobre arquivos inválidos e DICOM truncados. A suíte de entrega verifica a aplicação e a preservação da assinatura no laudo.
