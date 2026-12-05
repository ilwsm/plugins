# plugins

Плагины для Lampa.

## Содержимое

- `Shikimori.js`
- `anistar.js`
- `dlna.js` — перегляд і відтворення WMP DLNA (`192.168.1.2:2869`) напряму з Lampa без додаткових серверів на ПК
- `hide_comments.js`
- `key_test.js`
- `kp_reviews.js`
- `kp_reviews2.js`
- `no_panel_on_pause.js` — чистый экран плеера: нижняя панель только по кнопкам вверх/вниз, без значка паузы по центру, маленькие окошки справа сверху для паузы и перемотки
- `rating.js`
- `rezkacomment.js`
- `sisi.js` — копія плагіну «Клубничка» (si.skaz.tv) з вимкненим віддаленим `eval` та обмеженням запитів до локальної мережі
- `tmdb_reviews.js`

## scripts/

Вспомогательные скрипты, которые подключаются из плагинов.

- `scripts/nws-client-es5.js` — WebSocket-клиент для `sisi.js` (сохранённая копия без изменений)

## pages/

Отдельные веб-страницы (не плагины Lampa).

- `pages/spawn_search.html` — страница поиска торрентов
