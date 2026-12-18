# SoundCloud Follow-back & Tools

Userscript para **Tampermonkey** ou **Violentmonkey** com follow-back, histórico de seguidores, amigos em comum, downloads e controlos de velocidade/pitch no SoundCloud.

**Versão atual:** 2.27.4  
**Ficheiro:** [`SoundCloud.user.js`](./SoundCloud.user.js)

> Este projeto não é afiliado à SoundCloud. Usa-o apenas com contas e conteúdos que tenhas permissão para aceder ou descarregar.

## Funcionalidades

- **Follow-back:** verifica quem te segue de volta, diretamente no teu perfil.
- **Unfollow individual ou em massa:** com confirmação antes das ações.
- **Histórico local:** regista ganho e perda de seguidores e permite limpar o histórico.
- **Amigos em comum:** mostra resultados apenas em páginas de perfil raiz — não no feed.
- **Downloads:** capas, banners, faixas e álbuns/playlists em ZIP, quando existirem fontes acessíveis.
- **Mini-player:** botões de download e controlos de velocidade e pitch.
- **Presets de reprodução:** Speed up, Nightcore, Slowed e Daycore.

## Instalação

1. Instala o **Tampermonkey** ou o **Violentmonkey** no browser.
2. Descarrega o ficheiro [`SoundCloud.user.js`](./SoundCloud.user.js) deste repositório.
3. No gestor de userscripts, cria um novo script e importa o ficheiro — ou cola o conteúdo no editor.
4. Confirma que o script está ativo para `https://soundcloud.com/*`.
5. Recarrega a página do SoundCloud.

> O ficheiro deve terminar em **`.user.js`**. Um ficheiro `.txt` pode não ser reconhecido pelo gestor de userscripts.

Também podes usar o endereço **Raw** do ficheiro no GitHub como fonte de instalação, se o teu gestor de userscripts suporte essa opção.

## Como usar

### Follow-back e histórico

Abre o **teu próprio perfil** no SoundCloud e procura o botão ou link do script. O histórico é guardado localmente no browser/gestor de userscripts.

O unfollow em massa é destrutivo e não tem "desfazer" direto. Experimenta primeiro um unfollow individual.

### Amigos em comum

Abres um perfil de outra pessoa e o widget verifica os amigos em comum. Ele não deve aparecer em:

- `/` ou `/home` — feed;
- `/feed`, `/discover` ou `/stream`;
- páginas de faixas, listas ou outras áreas de navegação.

Esta funcionalidade depende de sessão e de acesso à API da SoundCloud.

### Downloads e reprodução

Os botões aparecem nos locais suportados pelo layout atual do SoundCloud, como action bars, capas, banners e mini-player. A disponibilidade dos downloads depende da faixa, das permissões do autor e das fontes acessíveis.

## Privacidade e armazenamento

- O script usa o armazenamento local fornecido pelo gestor de userscripts (`GM_setValue`/`GM_getValue`).
- Para ações autenticadas, lê o cookie de sessão `oauth_token` quando está disponível.
- Não há um backend próprio neste repositório.
- Quando são usadas fontes auxiliares de download, pode haver pedidos a esses serviços. Consulta as diretivas `@connect` no ficheiro para ver os domínios usados.
- **Não partilhes cookies, tokens ou dados da tua conta** ao abrir issues ou pedir ajuda.

## Solução de problemas

### O script não aparece

- Confirma que o ficheiro tem extensão `.user.js`.
- Confirma que está ativado para o SoundCloud no gestor de userscripts.
- Atualiza o script e faz um recarregamento forçado da página (`Ctrl+Shift+R` ou `Cmd+Shift+R`).

### Erro de `client_id` ou "client_id indisponível"

- Instala a versão mais recente: o script suporta os formatos atuais de hidratação da SoundCloud.
- Recarrega o SoundCloud.
- Se usares Brave, uBlock Origin, AdGuard ou outro bloqueador, verifica se está a bloquear pedidos do SoundCloud. Podes permitir o site apenas se estiveres confortável com isso.
- Abre a consola com `F12` e procura mensagens como `[SC Mutuals]` ou `[SC Follow-back]`.

### "Erro ao verificar amigos em comum"

- Confirma que estás num perfil raiz, não no feed.
- Confirma que tens sessão iniciada no SoundCloud.
- Envia a mensagem da consola `[SC Mutuals]`, sem cookies ou tokens.

### Unfollow ou download falhado

O unfollow depende da sessão e das permissões da API. Os downloads dependem da disponibilidade do conteúdo e podem estar limitados por DRM ou restrições do autor.

## Desenvolvimento

O script é autónomo: não tem dependências nem passo de build.

Para validar a sintaxe com Node.js:

```bash
node --check SoundCloud.user.js
```

Ao fazer uma release, atualiza o campo `@version` no cabeçalho do userscript.

## Aviso

O SoundCloud é uma marca do respetivo titular. Este projeto é uma ferramenta independente e não garante disponibilidade de funcionalidades, compatibilidade futura ou acesso a conteúdo protegido.

@cozyfeka x @roninxan
