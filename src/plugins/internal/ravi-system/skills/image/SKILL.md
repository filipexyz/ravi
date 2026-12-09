---
name: image
description: |
  Gera imagens via OpenAI (gpt-image-2 padrão) ou Gemini. Use quando o usuário pedir:
  - Gerar uma imagem a partir de texto
  - Editar/transformar uma imagem existente
  - Criar logos, ilustrações, arte
  - Mockups de UI, infográficos, ads
---

# Image

> Verbos: AGIR (mídia). Compõe com: whatsapp, pages.
> Solução com mais de uma peça? `ravi skills show solucoes` primeiro.

## TL;DR

Em sessão com chat de origem, a imagem será entregue automaticamente e essa entrega exige confirmação:

```bash
ravi image generate "<prompt>" --execute
```

Fora de um chat, sem `--send`, a geração e a persistência interna rodam diretamente: `ravi image generate "<prompt>"`.

Comportamento padrão:
- **Freio de entrega**: `--execute` só é exigido quando haverá auto-send para o chat de origem ou `--send` explícito
- **Async**: retorna na hora um `artifact_id`; a geração roda em background
- **Auto-send**: se a sessão tem chat de origem, a imagem é enviada lá automaticamente quando completar
- **Lifecycle events**: a sessão é notificada de completed/failed sem precisar de polling
- **Provider/modelo**: `openai` + `gpt-image-2` (configurável por instância)

NÃO faça polling. NÃO use `--sync`. NÃO use `--send` se há chat de origem. Os eventos chegam sozinhos.

## Contrato Do CLI

Rode com `--json` sempre que for decidir programaticamente. Com `--json`, falha sai em envelope `{success:false, op, error:{code, message, retryable, suggestedAction, ...}}`.

Falha do provedor de imagem vem tipada: `error.code` `IMAGE_PROVIDER_*` (`BILLING`, `QUOTA`, `RATE_LIMIT`, `MODEL_NOT_FOUND`, `INVALID_INPUT`, `AUTH`, `UNAVAILABLE`), com `retryable`, `mayHaveRun` e `suggestedAction`. Decida pelo `retryable`: billing, quota, auth, modelo inexistente e entrada inválida NÃO se repetem; limite por minuto e indisponibilidade podem repetir uma vez depois de esperar, e `UNAVAILABLE` pode já ter gerado (e cobrado) a imagem, então confira o artifact antes. No caminho assíncrono (padrão) a sessão dona recebe a frase para a pessoa e o resumo `[agente: ...]`, e o artifact guarda `errorDetails`.

Taxonomia de saída: `0` sucesso · `1` erro de execução (ex.: provider não configurado) · `2` erro de uso · `3` bloqueio por confirmação — não é falha: nenhum provider, artifact, worker ou sender foi acionado; o envelope traz `dryRun:true` e o plano de entrega resolvido.

Onde o freio existe: `image generate` exige `--execute` somente quando o contexto tem chat de origem ou quando `--send` solicita entrega externa. Sem entrega, a geração roda direto. `image atlas split` também roda direto; apenas `atlas split --send` exige `--execute`. Custo sem estimativa e limite configurado não cria confirmação isoladamente.

Checklist antes de responder sobre imagens:

- Tratei exit 3 como bloqueio de entrega, e não como falha da geração?
- Usei `--execute` somente quando o contexto ou `--send` realmente entregará a imagem?

## Comandos

| Comando | Uso |
|---|---|
| `ravi image generate "prompt"` | Gera 1 imagem; em chat com auto-send, acrescente `--execute` |
| `ravi image atlas split <atlas>` | Corta atlas/contact sheet em N crops localmente; `--send` requer `--execute` |

## Casos de uso

### 1. Gerar imagem nova
```bash
ravi image generate "purple cat floating in space, cinematic lighting"
```

### 2. Editar imagem existente
```bash
ravi image generate "remove background, add sunset" --source /tmp/photo.png
```

### 3. Aspect ratio e tamanho
```bash
ravi image generate "instagram story" --aspect 9:16 --size 1K
```

### 4. Múltiplas imagens consistentes (atlas)
Pra reduzir custo e manter estilo coerente, gere 1 atlas e divida:
```bash
ravi image generate "atlas 3x2 grid, 6 product variants, no gutter, no margin, photorealistic" \
  --provider gemini --aspect 3:2 --size 4K
# após completar:
ravi image atlas split /path/to/atlas.png \
  --cols 3 --rows 2 \
  --names red,blue,green,yellow,black,white \
  --send --execute
```

`--mode raw` é o default e corta exato; use `--mode trim` apenas se o atlas saiu com gutter.

## Opções principais (`generate`)

| Flag | Descrição |
|---|---|
| `--aspect <ratio>` | `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `9:16`, `16:9`, `21:9` |
| `--size <size>` | `1K`, `2K`, `4K` ou `LxA` (ex.: `1536x1024`, só OpenAI). No OpenAI, `2K`/`4K` viram `auto` e a proporção não é aplicada; com `1K` ou sem tamanho, a proporção é aproximada pro tamanho nativo mais próximo (o retorno avisa em `warnings`) |
| `--source <path>` | Imagem de referência pra edição (PNG/JPEG/WebP/GIF) |
| `--caption "<texto>"` | Caption ao enviar (default = prompt) |
| `--quality <level>` | `low`, `medium`, `high`, `auto`. Sem a flag, vale o padrão configurado (agent, instância ou `image.quality`); sem ele, segue o `--mode`: `low` no `fast` (padrão) e `high` no `quality`. O Gemini ignora |
| `--mode <fast\|quality>` | `fast` (padrão): no Gemini, modelo flash e, no OpenAI, qualidade `low`. `quality`: no Gemini, modelo pro e, no OpenAI, qualidade `high`. No Gemini o modo só escolhe o modelo quando nenhum está configurado (`--model`, padrão de agent/instância/`image.model`/`RAVI_IMAGE_MODEL` ou `GEMINI_IMAGE_MODEL` vencem). Um `--quality` explícito vale mais que o `--mode` |
| `--format <fmt>` | `png`, `jpeg`, `webp` (só OpenAI) |
| `--background <mode>` | `transparent`, `opaque`, `auto` (só OpenAI) |

### Quality lever
- **No OpenAI, sem `--quality` e sem padrão configurado, a imagem sai em `low`** (no modo `fast`, o padrão). Passe `--quality auto` (ou `medium`/`high`) sempre que o resultado importar; o retorno traz um aviso em `warnings` quando a qualidade caiu pro padrão
- Use `--quality low` quando latência importa (ad iteration, mockup rápido)
- Use `medium` ou `high` pra texto pequeno, infográfico denso, retrato close-up, identidade
- `auto` é seguro pra maioria dos casos

### Avisos (`warnings`)
O retorno de `generate` traz `warnings` (lista de frases) quando o provider não atende o pedido exatamente: qualidade que caiu pro padrão `low`, `2K`/`4K` enviado como `auto`, proporção aproximada pra um tamanho nativo (ou não aplicada com `2K`/`4K`), opção ignorada pelo Gemini (quality, format, background, compression; vale também quando vem de um padrão da instância ou do setting) e modelo padrão de outro provider que foi descartado. Leia os avisos antes de entregar a imagem.

## Opções avançadas (raras)

| Flag | Quando usar |
|---|---|
| `--provider gemini` | Forçar Gemini em vez de OpenAI |
| `--model <model>` | Override do modelo do provider (passa como foi dado). Um modelo *padrão* (instância, agent ou setting) só vale pro provider a que pertence: `gpt-image-*`, `chatgpt-image-*` e `dall-e-*` são tratados como OpenAI, `gemini-*` e `imagen-*` como Gemini (classificação só; `imagen-*` não foi verificado no provider); um padrão do outro provider é descartado com aviso |
| `--sync` | **Só** quando o script local precisa do path do arquivo |
| `--send` | Forçar envio quando contexto não tem chat origem |
| `--execute` | Confirmar entrega por auto-send ou `--send`; desnecessário sem entrega |
| `-o <dir>` | Salvar em diretório específico (default `/tmp`) |
| `--compression <0-100>` | jpeg/webp output compression |

## Prompting — fundamentos do gpt-image-2

Esses padrões vieram de teste em produção do OpenAI Image2. Aplique conforme a tarefa:

### Estrutura + objetivo
Escreva na ordem: **background/cena → subject → detalhes-chave → constraints**. Inclua o uso pretendido (ad, UI mock, infográfico) — isso seta o "modo" e nível de polimento. Pra prompts complexos, use seções rotuladas curtas em vez de um parágrafo longo.

### Formato de prompt
Qualquer formato funciona se a intenção for clara: prompt mínimo, parágrafo descritivo, JSON-like, instruction-style, tag-based. Pra sistemas em produção, prefira template skimmable em vez de sintaxe esperta.

### Especificidade + quality cues
Seja concreto sobre **materiais, formas, texturas e meio visual** (photo, watercolor, 3D render). Adicione "alavancas de qualidade" só quando precisar:
- `film grain`
- `textured brushstrokes`
- `macro detail`

Pra fotorrealismo, **inclua a palavra `photorealistic` no prompt** — isso engaja o modo fotorrealista do modelo. Alternativas: `real photograph`, `taken on a real camera`, `professional photography`, `iPhone photo`. Specs detalhadas de câmera (lens, ISO, etc) são interpretadas livremente — use mais pra look/composição que pra simulação física exata.

### Composição
- **Framing**: close-up, wide, top-down
- **Ângulo**: eye-level, low-angle, dutch tilt
- **Luz/mood**: soft diffuse, golden hour, high-contrast, neon
- **Layout**: "logo top-right", "subject centered with negative space on left"

Pra cenas wide, cinematic, low-light, chuva ou neon, adicione **escala, atmosfera e cor** explícitas — senão o modelo troca mood por surface realism.

### Pessoas, pose e ação
Descreva escala, body framing, olhar e interação com objetos:
- `full body visible, feet included`
- `child-sized relative to the table`
- `looking down at the open book, not at the camera`
- `hands naturally gripping the handlebars`

### Constraints (o que mudar vs preservar)
Explicite exclusões e invariantes:
- `no watermark`, `no extra text`, `no logos/trademarks`
- `preserve identity / geometry / layout / brand elements`

Pra edits cirúrgicos: **`change only X` + `keep everything else the same`**, e repita a preserve-list em cada iteração. Se for surgical, diga também: `do not alter saturation, contrast, layout, arrows, labels, camera angle, or surrounding objects`.

### Texto na imagem
- Coloque texto literal em **aspas** ou **CAIXA ALTA**
- Especifique tipografia: font style, size, color, placement
- Para texto em português, escreva as palavras **com acentuação correta no prompt** e adicione uma constraint explícita: `preserve Portuguese accents exactly; do not remove accents or cedilla`.
- Para labels curtos/importantes em português, inclua uma linha `Texto exato:` com cada label final já acentuado. Se o modelo costuma errar, soletre a palavra acentuada caractere por caractere, incluindo acentos e cedilha. Exemplo: `PERMISSÃO = P E R M I S S Ã O`, `AÇÃO = A Ç Ã O`, `NÃO = N Ã O`.
- Evite versões sem acento como fallback (`permissao`, `acao`, `nao`) quando o texto final precisa aparecer em português; isso ensina o modelo a renderizar a forma errada.
- Pra palavras difíceis (nomes de marca, grafia incomum), **soletre letra-por-letra**
- Use `--quality medium` ou `high` pra texto pequeno, painel denso, multi-font

### Múltiplas imagens (compositing)
Referencie cada input por índice e descrição:
- `Image 1: product photo. Image 2: style reference.`
- `Apply Image 2's style to Image 1`
- `Put the bird from Image 1 on the elephant in Image 2`

### Iterar em vez de sobrecarregar
Comece com prompt limpo e refine com mudanças pequenas single-shot:
- `make lighting warmer`
- `remove the extra tree`
- `restore the original background`

Use referências como `same style as before` ou `the subject` pra leverage de contexto. Re-especifique detalhes críticos se eles começarem a deriva.

## Defaults (configurar uma vez)

Por instância:
```bash
ravi instances set main defaults '{"image_provider":"openai","image_model":"gpt-image-2","image_quality":"auto","image_format":"png"}'
```

Global:
```bash
ravi settings set image.provider openai
ravi settings set image.model gpt-image-2   # vale só quando o provider é openai; com --provider gemini é descartado (aviso em warnings)
```

## Inspecionar artifacts (debug)

Toda imagem é registrada em `ravi artifacts`. Pra inspeção manual:
```bash
ravi artifacts list --kind image
ravi artifacts show <artifact-id> --json
ravi artifacts events <artifact-id> --json
```

## Limitações
- API key obrigatória no `~/.ravi/.env`: `OPENAI_API_KEY` (default) ou `GEMINI_API_KEY`
- Prompts podem ser bloqueados por filtros de segurança
- Modelos são preview — podem mudar comportamento

## Não fazer

- ❌ Polling em loop esperando o artifact
- ❌ `--sync` sem motivo claro (trava a sessão até o provider responder)
- ❌ `--send` quando a sessão já tem chat de origem (auto-send acontece)
- ❌ Prompt único gigante quando dá pra iterar em passos
- ❌ Specs de câmera ultra-precisas esperando simulação física exata
