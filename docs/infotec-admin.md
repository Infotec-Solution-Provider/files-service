# Adaptador administrativo Infotec / armazenamento

`POST /api/internal/admin`, audiência `files`, fonte `storage`. Configure o contexto Ed25519 padrão
(`ADMIN_ENVIRONMENT`, `ADMIN_CONTROL_PUBLIC_KEYS`, `ADMIN_REVISION_KEY`) e `FILES_SECRETS_KEY`
(32 bytes em hexadecimal) antes de salvar tokens protegidos.

Preflight no banco FILES do ambiente selecionado: `storages` e `admin_operation_receipts` InnoDB;
coluna nullable `storages.token_enc` presente. `migrations/20261111_001_infotec_admin.sql` contém
leituras de preflight, ALTER dirigido somente quando a coluna está ausente e criação dos recibos.
Execute e valide a migration antes do novo runtime/Prisma. Não há DDL durante requisições.

Edita armazenamentos existentes por `target.resourceId`; IDs de outro tenant são recusados.
Mantém exatamente um padrão por tenant e não cria/move/remove arquivos. `getTargets`/`resources`
retornam somente identificação/tipo/padrão. URLs com credenciais legadas são redigidas na leitura;
novas URLs devem ser HTTP(S) sem usuário/senha. Token não é devolvido e novas gravações usam
AES-256-GCM autenticado pelo tenant e ID. Leitura do token legado é compatível até sua substituição.
Retenha a chave mestra: perdê-la impede abrir os tokens cifrados.

Salvar persiste configuração e recibo juntos, mas retorna `pending`; não troca clientes ativos.
Aplicar exige revisão, registra intenção durável e gera todos os clientes do tenant antes da troca
do cache. `COMMITTED/applied` só é devolvido quando o cache corresponde à revisão persistida.
Falha, timeout ou perda de recibo após efeito retorna `UNKNOWN` e não é repetida com o mesmo UUID.
`getReceipt` verifica ator/tenant/fonte/alvo, sem comparar o comando de consulta ao hash de gravação.

Testes: `npm run build`; `node --test dist/admin/admin-router.test.js`; `npm test` para regressões.
Os testes administrativos usam doubles de cache. O teste opcional `src/admin/admin-mysql.test.ts`
é restrito ao container local `infotec-admin-integrations-20261111`, conexão `127.0.0.1:13379`, banco
`admin_integrations_files`, tabelas `storages` e `admin_operation_receipts`. Com `ADMIN_TEST_MYSQL_URL`
apontando a esse banco, validou o novo schema, token cifrado, receipt e rollback real em falha induzida
na inserção do recibo. Não comprova schema de produção nem acesso a storage-client real.
