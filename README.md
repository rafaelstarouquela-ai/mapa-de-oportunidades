# Mapa de Oportunidades

Busca restaurantes com telefone público ou WhatsApp informado e sem site cadastrado no OpenStreetMap. Telefones sem WhatsApp explicitamente listado são identificados como não confirmados. Não é necessária chave de API nem conta paga. A aplicação consulta os serviços públicos do Nominatim (para localizar a cidade) e do Overpass API (para consultar os dados do OpenStreetMap).

## Site público

Acesse [Mapa de Oportunidades](https://rafaelstarouquela-ai.github.io/mapa-de-oportunidades/). No GitHub Pages, a busca roda no navegador e consulta diretamente os serviços públicos do OpenStreetMap; não é necessário instalar Node.js.

Quando a cidade tiver menos de 100 fichas elegíveis, a busca é ampliada para todo o estado. Os resultados aparecem em lotes de até 100 com a opção “Carregar mais”. A quantidade não é garantida: só entram telefones listados no OSM, e nenhum número é validado como conta ativa no WhatsApp.

## Executar

- Requer Node.js 18 ou superior e acesso à internet.
- Execute `npm start` e abra `http://localhost:3000`.
- Pesquise no formato `Restaurantes em Curitiba, PR`.

Os serviços públicos podem impor limites de uso ou ficar temporariamente indisponíveis; a aplicação reduz chamadas de geocodificação e mantém resultados em cache por alguns minutos. Para uso intenso ou comercial em escala, consulte as políticas do Nominatim e do Overpass e considere um provedor de dados próprio.

## Sobre os dados

Os dados do OpenStreetMap são colaborativos e podem estar ausentes ou desatualizados. “Sem site” significa apenas que não há site cadastrado na ficha do OSM; não prova que o restaurante não tenha site. A busca aceita valores utilizáveis em `contact:whatsapp`, `contact:phone` ou `phone`. Só o primeiro identifica um WhatsApp explicitamente listado; os outros são telefones públicos cujo suporte a WhatsApp não foi confirmado. Nenhum número é validado como conta ativa. Restaurantes que compartilham o mesmo telefone aparecem uma única vez, priorizando a ficha que informa WhatsApp explicitamente. O índice ordena por horário, endereço, tipo de cozinha e indicação de delivery/retirada — não estima intenção ou potencial de compra. A interface inclui links para o Google Maps e para a ficha do OpenStreetMap.

O botão “Já contatei” grava o ID do restaurante no armazenamento local do navegador e oculta esse restaurante nas próximas buscas nesse navegador.

Dados © contribuidores do OpenStreetMap, disponíveis sob a licença ODbL.
