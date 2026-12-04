(function () {
    'use strict';

    if (window.plugin_dlna_http) return;
    window.plugin_dlna_http = true;

    var HOST_KEY = 'dlna_wmp_host';
    var UUID_KEY = 'dlna_wmp_uuid';
    var CTRL_KEY = 'dlna_control_url';
    var MODE_KEY = 'dlna_playback_mode';

    var DEFAULT_HOST = 'http://192.168.1.2:2869';
    var DEFAULT_UUID = '5833bde6-2770-4ccf-a03f-6536aef1f124';
    var PAGE_SIZE = 120;

    function hasGmXhr() {
        return typeof window.GM_xmlhttpRequest === 'function';
    }

    function wmpHost() {
        var v = (Lampa.Storage.get(HOST_KEY, DEFAULT_HOST) + '').trim();
        v = v || DEFAULT_HOST;
        if (!/^https?:\/\//i.test(v)) v = 'http://' + v;
        if (!/:[0-9]+$/.test(v)) v += ':2869';
        return v.replace(/\/+$/, '');
    }

    function wmpUuid() {
        var v = (Lampa.Storage.get(UUID_KEY, DEFAULT_UUID) + '').trim();
        v = v || DEFAULT_UUID;
        return v.replace(/^uuid:/i, '');
    }

    function defaultControlUrl() {
        var custom = (Lampa.Storage.get(CTRL_KEY, '') + '').trim();
        if (custom) return custom;
        return wmpHost() + '/upnphost/udhisapi.dll?control=uuid:' + wmpUuid() + '+urn:upnp-org:serviceId:ContentDirectory';
    }

    function deviceDescUrl() {
        return wmpHost() + '/upnphost/udhisapi.dll?content=uuid:' + wmpUuid();
    }

    function playbackMode() {
        return (Lampa.Storage.get(MODE_KEY, 'auto') + '').trim() || 'auto';
    }

    function hostOnly(url) {
        var m = /^https?:\/\/([^/:]+)/i.exec(url || '');
        return m ? m[1] : '192.168.1.2';
    }

    function normalizeMediaHost(url) {
        if (!url) return '';
        var targetHost = hostOnly(wmpHost());
        return url.replace(/^(https?:\/\/)(127\.0\.0\.1|localhost)(?=[:/]|$)/i, '$1' + targetHost);
    }

    function httpCall(opts) {
        var aborted = false;
        var xhrObj = null;

        if (hasGmXhr()) {
            try {
                xhrObj = window.GM_xmlhttpRequest({
                    method: opts.method || 'GET',
                    url: opts.url,
                    headers: opts.headers || {},
                    data: opts.data || null,
                    timeout: opts.timeout || 12000,
                    onload: function (resp) {
                        if (aborted) return;
                        if (resp.status >= 200 && resp.status < 300) {
                            opts.ok(resp.responseText || '');
                        } else {
                            opts.fail('HTTP ' + resp.status + ' (' + opts.url + ')');
                        }
                    },
                    onerror: function () {
                        if (aborted) return;
                        opts.fail('Мережева помилка при запиті до ' + wmpHost());
                    },
                    ontimeout: function () {
                        if (aborted) return;
                        opts.fail('Таймаут з\'єднання з ' + wmpHost());
                    }
                });
                return {
                    clear: function () {
                        aborted = true;
                        try {
                            if (xhrObj && xhrObj.abort) xhrObj.abort();
                        } catch (e) {}
                    }
                };
            } catch (e) {
                // Fall back to regular XMLHttpRequest if GM_xmlhttpRequest throws
            }
        }

        var xhr = new XMLHttpRequest();
        xhr.open(opts.method || 'GET', opts.url, true);
        xhr.timeout = opts.timeout || 12000;
        if (opts.headers) {
            for (var k in opts.headers) {
                if (Object.prototype.hasOwnProperty.call(opts.headers, k)) {
                    try {
                        xhr.setRequestHeader(k, opts.headers[k]);
                    } catch (eHdr) {}
                }
            }
        }
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4 || aborted) return;
            if (xhr.status >= 200 && xhr.status < 300) {
                opts.ok(xhr.responseText || '');
            } else if (xhr.status === 0) {
                opts.fail('CORS / мережа заблокувала запит (GM_xmlhttpRequest ' + (hasGmXhr() ? 'помилка' : 'відсутній') + ')');
            } else {
                opts.fail('HTTP ' + xhr.status);
            }
        };
        xhr.ontimeout = function () {
            if (!aborted) opts.fail('Таймаут з\'єднання з ' + wmpHost());
        };
        xhr.send(opts.data || null);

        return {
            clear: function () {
                aborted = true;
                try {
                    xhr.abort();
                } catch (e) {}
            }
        };
    }

    function escapeXml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&apos;');
    }

    function tagNode(parent, localName, prefix) {
        var nodes = parent.getElementsByTagNameNS ? parent.getElementsByTagNameNS('*', localName) : null;
        if (nodes && nodes.length) return nodes[0];
        if (prefix) {
            nodes = parent.getElementsByTagName(prefix + ':' + localName);
            if (nodes && nodes.length) return nodes[0];
        }
        nodes = parent.getElementsByTagName(localName);
        return (nodes && nodes.length) ? nodes[0] : null;
    }

    function tagText(parent, localName, prefix) {
        var n = tagNode(parent, localName, prefix);
        return n ? (n.textContent || '').trim() : '';
    }

    function parseDidl(didlText) {
        var parser = new DOMParser();
        var doc = parser.parseFromString(didlText, 'text/xml');
        var containers = [];
        var items = [];
        var i, j;

        var cNodes = doc.getElementsByTagName('container');
        for (i = 0; i < cNodes.length; i++) {
            var c = cNodes[i];
            containers.push({
                id: c.getAttribute('id') || '',
                title: tagText(c, 'title', 'dc') || '(папка)',
                count: parseInt(c.getAttribute('childCount') || '0', 10) || 0
            });
        }

        var iNodes = doc.getElementsByTagName('item');
        for (i = 0; i < iNodes.length; i++) {
            var it = iNodes[i];
            var cls = tagText(it, 'class', 'upnp');
            var resNodes = it.getElementsByTagName('res');
            var origUrl = '';
            var origMime = '';
            var origRes = '';
            var duration = '';
            var hd720Url = '';
            var hd720BlUrl = '';
            var sd480Url = '';
            var tsUrl = '';

            for (j = 0; j < resNodes.length; j++) {
                var r = resNodes[j];
                var url = normalizeMediaHost((r.textContent || '').trim());
                if (!url || !/^https?:\/\//i.test(url)) continue;

                var proto = r.getAttribute('protocolInfo') || '';
                var resolution = r.getAttribute('resolution') || '';
                var dur = r.getAttribute('duration') || '';
                var mime = proto.split(':')[2] || '';
                var isTranscode = proto.indexOf('DLNA.ORG_CI=1') !== -1 || url.indexOf('formatID=') !== -1;

                if (!origUrl && !isTranscode) {
                    origUrl = url;
                    origMime = mime;
                    origRes = resolution;
                    duration = dur;
                } else if (url.indexOf('formatID=68') !== -1) {
                    hd720Url = url;
                    if (!duration && dur) duration = dur;
                } else if (url.indexOf('formatID=66') !== -1) {
                    hd720BlUrl = url;
                    if (!duration && dur) duration = dur;
                } else if (url.indexOf('formatID=62') !== -1) {
                    sd480Url = url;
                    if (!duration && dur) duration = dur;
                } else if (mime.indexOf('video/mp4') !== -1 && !hd720Url && resolution.indexOf('1280x') === 0) {
                    hd720Url = url;
                } else if (mime.indexOf('video/mp4') !== -1 && !sd480Url) {
                    sd480Url = url;
                } else if ((url.indexOf('formatID=108') !== -1 || url.indexOf('formatID=114') !== -1) && !tsUrl) {
                    tsUrl = url;
                }
            }

            if (!origUrl) origUrl = hd720Url || hd720BlUrl || sd480Url || tsUrl;
            if (!origUrl) continue;
            if (cls && cls.indexOf('videoItem') === -1 && origMime.indexOf('video/') !== 0) continue;

            var isNativeHtml5 = origMime.toLowerCase().indexOf('video/mp4') !== -1 ||
                origMime.toLowerCase().indexOf('video/webm') !== -1 ||
                /\.(mp4|m4v|webm)(?:\?|$)/i.test(origUrl);

            items.push({
                id: it.getAttribute('id') || origUrl,
                title: tagText(it, 'title', 'dc') || it.getAttribute('id') || 'Video',
                duration: duration,
                resolution: origRes,
                mime: origMime,
                isNativeHtml5: isNativeHtml5,
                origUrl: origUrl,
                hdUrl: hd720Url || hd720BlUrl || '',
                sdUrl: sd480Url || '',
                tsUrl: tsUrl || '',
                art: normalizeMediaHost(tagText(it, 'albumArtURI', 'upnp'))
            });
        }

        return {containers: containers, items: items};
    }

    function soapBrowse(objectId, start, count, ok, fail) {
        var envelope =
            '<?xml version="1.0" encoding="utf-8"?>' +
            '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
            '<s:Body>' +
            '<u:Browse xmlns:u="urn:schemas-upnp-org:service:ContentDirectory:1">' +
            '<ObjectID>' + escapeXml(objectId || '0') + '</ObjectID>' +
            '<BrowseFlag>BrowseDirectChildren</BrowseFlag>' +
            '<Filter>*</Filter>' +
            '<StartingIndex>' + (start || 0) + '</StartingIndex>' +
            '<RequestedCount>' + (count || PAGE_SIZE) + '</RequestedCount>' +
            '<SortCriteria></SortCriteria>' +
            '</u:Browse>' +
            '</s:Body>' +
            '</s:Envelope>';

        return httpCall({
            method: 'POST',
            url: defaultControlUrl(),
            headers: {
                'Content-Type': 'text/xml; charset="utf-8"',
                'SOAPACTION': '"urn:schemas-upnp-org:service:ContentDirectory:1#Browse"'
            },
            data: envelope,
            timeout: 12000,
            ok: function (xmlText) {
                try {
                    var doc = new DOMParser().parseFromString(xmlText, 'text/xml');
                    var resultStr = tagText(doc, 'Result');
                    var totalMatches = parseInt(tagText(doc, 'TotalMatches') || '0', 10) || 0;
                    var numberReturned = parseInt(tagText(doc, 'NumberReturned') || '0', 10) || 0;
                    var parsed = resultStr ? parseDidl(resultStr) : {containers: [], items: []};
                    ok({
                        objectId: objectId,
                        totalMatches: totalMatches,
                        numberReturned: numberReturned,
                        containers: parsed.containers,
                        items: parsed.items
                    });
                } catch (e) {
                    fail('Помилка розбору XML від DLNA');
                }
            },
            fail: fail
        });
    }

    function discoverControlUrl(ok, fail) {
        return httpCall({
            method: 'GET',
            url: deviceDescUrl(),
            timeout: 6000,
            ok: function (xmlText) {
                try {
                    var doc = new DOMParser().parseFromString(xmlText, 'text/xml');
                    var svcs = doc.getElementsByTagName('service');
                    var name = tagText(doc, 'friendlyName') || 'DLNA Server';
                    var foundCtrl = '';
                    for (var i = 0; i < svcs.length; i++) {
                        var st = tagText(svcs[i], 'serviceType');
                        if (st.indexOf('ContentDirectory') !== -1) {
                            var cu = tagText(svcs[i], 'controlURL');
                            if (cu) {
                                foundCtrl = /^https?:\/\//i.test(cu) ? cu : (wmpHost() + (cu.charAt(0) === '/' ? '' : '/') + cu);
                                break;
                            }
                        }
                    }
                    if (foundCtrl) Lampa.Storage.set(CTRL_KEY, foundCtrl);
                    ok({name: name, controlUrl: foundCtrl || defaultControlUrl()});
                } catch (e) {
                    fail('Не вдалося розібрати опис пристрою WMP');
                }
            },
            fail: fail
        });
    }

    function formatBadge(item) {
        var parts = [];
        if (item.isNativeHtml5) parts.push('MP4');
        else if (item.mime) parts.push(item.mime.replace('video/', '').replace('x-', '').toUpperCase());
        if (item.hdUrl) parts.push('720p AAC');
        if (item.resolution && item.resolution !== 'None') parts.push(item.resolution);
        if (item.duration) parts.push(item.duration.replace(/\.\d+$/, ''));
        return parts.join(' • ');
    }

    function buildPlayPayload(item) {
        var mode = playbackMode();
        var quality = {};

        if (item.hdUrl) quality['720p MP4 (WMP)'] = item.hdUrl;
        quality['Оригінал (10243)'] = item.origUrl;
        if (item.sdUrl) quality['480p MP4 (WMP)'] = item.sdUrl;
        if (item.tsUrl) quality['720p TS (WMP)'] = item.tsUrl;

        var chosen = item.origUrl;
        if (mode === 'hd_mp4') {
            chosen = item.hdUrl || item.sdUrl || item.origUrl;
        } else if (mode === 'orig') {
            chosen = item.origUrl;
        } else if (mode === 'sd_mp4') {
            chosen = item.sdUrl || item.hdUrl || item.origUrl;
        } else {
            chosen = item.isNativeHtml5 ? item.origUrl : (item.hdUrl || item.sdUrl || item.origUrl);
        }

        var hash = Lampa.Utils.hash('dlna_' + (item.id || item.origUrl));
        return {
            title: item.title,
            url: chosen,
            quality: quality,
            subtitles: [],
            timeline: Lampa.Timeline.view(hash),
            poster: item.art || ''
        };
    }

    function dlnaComponent(object) {
        var comp = this;
        var scroll = new Lampa.Scroll({mask: true, over: true});
        var files = new Lampa.Explorer(object);
        var filter = new Lampa.Filter(object);
        var last = false;
        var destroyed = false;
        var requests = [];
        var currentData = {containers: [], items: [], totalMatches: 0};
        var currentStart = 0;
        var searchQuery = (object.search || '').toLowerCase();

        scroll.body().addClass('torrent-list');
        scroll.minus(files.render().find('.explorer__files-head'));

        function clearRequests() {
            requests.forEach(function (r) {
                if (r && r.clear) r.clear();
            });
            requests = [];
        }

        function openFolder(id, title) {
            Lampa.Activity.push({
                url: '',
                title: 'DLNA · ' + title,
                component: 'dlna_browser',
                object_id: id,
                page: 1
            });
        }

        function playVideo(item, allItems, idx) {
            var playlist = allItems.map(buildPlayPayload);
            var main = playlist[idx] || buildPlayPayload(item);
            Lampa.Player.play(main);
            Lampa.Player.playlist(playlist);
        }

        function renderEmpty(msg) {
            var empty = Lampa.Template.get('list_empty');
            if (msg) empty.find('.empty__descr').text(msg);
            scroll.append(empty);
        }

        function appendItemNode(node) {
            node.on('hover:focus nav_focus', function (event) {
                last = event.target;
                scroll.update($(event.target), true);
            });
            scroll.append(node);
        }

        function renderList(appendMode) {
            if (!appendMode) {
                last = false;
                scroll.clear();
                scroll.reset();
            } else {
                scroll.render().find('.dlna-more').remove();
            }

            var containers = currentData.containers || [];
            var items = currentData.items || [];

            if (searchQuery) {
                containers = containers.filter(function (c) {
                    return (c.title || '').toLowerCase().indexOf(searchQuery) !== -1;
                });
                items = items.filter(function (it) {
                    return (it.title || '').toLowerCase().indexOf(searchQuery) !== -1;
                });
            }

            if (!appendMode && !containers.length && !items.length) {
                renderEmpty(searchQuery ? ('Нічого не знайдено: ' + searchQuery) : 'Папка порожня');
                comp.start(true);
                return;
            }

            containers.forEach(function (c) {
                var row = Lampa.Template.get('dlna_folder', {
                    title: c.title,
                    info: c.count ? (c.count + ' ел.') : 'Папка'
                });
                row.on('hover:enter', function () {
                    openFolder(c.id, c.title);
                });
                appendItemNode(row);
            });

            items.forEach(function (it, idx) {
                var row = Lampa.Template.get('dlna_video', {
                    title: it.title,
                    info: formatBadge(it) || 'DLNA'
                });
                if (it.art) {
                    var thumb = $('<img class="dlna-thumb" alt="">').attr('src', it.art);
                    thumb.on('error', function () {
                        $(this).remove();
                    });
                    row.find('.dlna-icon-slot').empty().append(thumb);
                }
                var tl = Lampa.Timeline.view(Lampa.Utils.hash('dlna_' + (it.id || it.origUrl)));
                row.append(Lampa.Timeline.render(tl));
                row.on('hover:enter', function () {
                    playVideo(it, items, idx);
                });
                appendItemNode(row);
            });

            var loadedCount = currentStart + (currentData.numberReturned || 0);
            if (!searchQuery && currentData.totalMatches > loadedCount) {
                var more = Lampa.Template.get('dlna_folder', {
                    title: 'Завантажити ще (' + loadedCount + ' / ' + currentData.totalMatches + ')',
                    info: 'Наступна сторінка'
                }).addClass('dlna-more');
                more.on('hover:enter', function () {
                    loadBrowse(loadedCount, true);
                });
                appendItemNode(more);
            }

            comp.start(!appendMode);
        }

        function loadBrowse(start, appendMode) {
            comp.loading(true);
            var objId = object.object_id || '15';
            var req = soapBrowse(objId, start, PAGE_SIZE, function (data) {
                if (destroyed) return;
                comp.loading(false);
                currentStart = start;
                if (appendMode) {
                    currentData.containers = currentData.containers.concat(data.containers || []);
                    currentData.items = currentData.items.concat(data.items || []);
                    currentData.totalMatches = data.totalMatches || 0;
                    currentData.numberReturned = data.numberReturned || 0;
                } else {
                    currentData = {
                        containers: data.containers || [],
                        items: data.items || [],
                        totalMatches: data.totalMatches || 0,
                        numberReturned: data.numberReturned || 0
                    };
                }
                renderList(appendMode);
            }, function (err) {
                if (destroyed) return;
                comp.loading(false);
                if (!appendMode) {
                    scroll.clear();
                    renderEmpty(err);
                    comp.start(true);
                } else {
                    Lampa.Noty.show(err);
                }
            });
            requests.push(req);
        }

        function setupFilter() {
            filter.set('sort', [
                {title: 'Папки', id: '15'},
                {title: 'Відео', id: '2'},
                {title: 'Усі відео', id: '8'},
                {title: 'Серії', id: 'E'},
                {title: 'Корінь DLNA', id: '0'},
                {title: 'Оновити', id: '_refresh'}
            ]);

            filter.onSelect = function (type, a) {
                if (type === 'sort' && a && a.id) {
                    if (a.id === '_refresh') {
                        loadBrowse(0, false);
                    } else {
                        openFolder(a.id, a.title);
                    }
                }
            };

            filter.onSearch = function (value) {
                searchQuery = (value || '').trim().toLowerCase();
                renderList(false);
            };

            filter.onBack = function () {
                comp.start(false);
            };
        }

        this.create = function () {
            setupFilter();
            files.appendHead(filter.render());
            files.appendFiles(scroll.render());
            loadBrowse(0, false);
            return this.render();
        };

        this.render = function () {
            return files.render();
        };

        this.start = function (firstSelect) {
            if (!Lampa.Activity.active() || Lampa.Activity.active().activity !== this.activity) return;
            if (firstSelect || !last) {
                last = scroll.render().find('.selector').eq(0)[0] || false;
            }
            Lampa.Controller.add('content', {
                toggle: function () {
                    Lampa.Controller.collectionSet(scroll.render(), files.render());
                    Lampa.Controller.collectionFocus(last || false, scroll.render());
                },
                up: function () {
                    if (Navigator.canmove('up')) Navigator.move('up');
                    else Lampa.Controller.toggle('head');
                },
                down: function () {
                    Navigator.move('down');
                },
                right: function () {
                    if (Navigator.canmove('right')) Navigator.move('right');
                    else filter.show('Розділи', 'filter');
                },
                left: function () {
                    if (Navigator.canmove('left')) Navigator.move('left');
                    else Lampa.Controller.toggle('menu');
                },
                back: this.back
            });
            if (this.inActivity()) Lampa.Controller.toggle('content');
        };

        this.loading = function (state) {
            if (state) comp.activity.loader(true);
            else {
                comp.activity.loader(false);
                if (Lampa.Activity.active() && Lampa.Activity.active().activity === this.activity && this.inActivity()) {
                    this.activity.toggle();
                }
            }
        };

        this.inActivity = function () {
            var body = $('body');
            return !(body.hasClass('settings--open') || body.hasClass('menu--open') || body.hasClass('keyboard-input--visible') || body.hasClass('selectbox--open') || body.hasClass('search--open') || $('div.modal').length);
        };

        this.back = function () {
            Lampa.Activity.backward();
        };

        this.pause = function () {};
        this.stop = function () {};

        this.destroy = function () {
            destroyed = true;
            clearRequests();
            filter.destroy();
            files.destroy();
            scroll.destroy();
        };
    }

    function addTemplatesAndStyles() {
        if (Lampa.Template && Lampa.Template.add) {
            Lampa.Template.add(
                'dlna_folder',
                '<div class="online selector dlna-row"><div class="online__body">' +
                '<div class="dlna-icon-slot">' +
                '<svg viewBox="0 0 128 112" fill="none" xmlns="http://www.w3.org/2000/svg"><rect y="20" width="128" height="92" rx="13" fill="white"/><path d="M29.9963 8H98.0037C96.0446 3.3021 91.4079 0 86 0H42C36.5921 0 31.9555 3.3021 29.9963 8Z" fill="white" fill-opacity="0.23"/><rect x="11" y="8" width="106" height="76" rx="13" fill="white" fill-opacity="0.51"/></svg>' +
                '</div>' +
                '<div class="online__title dlna-title">{title}</div>' +
                '<div class="online__quality dlna-info">{info}</div>' +
                '</div></div>'
            );
            Lampa.Template.add(
                'dlna_video',
                '<div class="online selector dlna-row"><div class="online__body">' +
                '<div class="dlna-icon-slot">' +
                '<svg viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="64" cy="64" r="56" stroke="white" stroke-width="14"/><path d="M90.5 64.3827 50 87.7654V41l40.5 23.3827Z" fill="white"/></svg>' +
                '</div>' +
                '<div class="online__title dlna-title">{title}</div>' +
                '<div class="online__quality dlna-info">{info}</div>' +
                '</div></div>'
            );
        }

        if (!$('#dlna-http-style').length) {
            $('body').append(
                '<style id="dlna-http-style">' +
                '.dlna-row .online__body{position:relative;min-height:2.8em}' +
                '.dlna-icon-slot{position:absolute;left:0;top:0;width:2.6em;height:2.6em;display:flex;align-items:center;justify-content:center;overflow:hidden;border-radius:0.3em}' +
                '.dlna-icon-slot svg{width:2.2em;height:2.2em}' +
                '.dlna-thumb{width:2.6em;height:2.6em;object-fit:cover;border-radius:0.3em}' +
                '.dlna-title{padding-left:3.3em!important}' +
                '.dlna-info{padding-left:3.9em!important;opacity:0.75}' +
                '</style>'
            );
        }
    }

    function openRoot() {
        Lampa.Activity.push({
            url: '',
            title: 'DLNA · Папки',
            component: 'dlna_browser',
            object_id: '15',
            page: 1
        });
    }

    function addMenu() {
        var menu = $('.menu .menu__list').eq(0);
        if (!menu.length || $('.menu__item.selector[data-action="dlna_http"]').length) return;

        var button = $(
            '<li class="menu__item selector" data-action="dlna_http">' +
            '<div class="menu__ico">' +
            '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" xmlns="http://www.w3.org/2000/svg">' +
            '<rect x="2" y="4" width="20" height="6" rx="2"/><rect x="2" y="14" width="20" height="6" rx="2"/><circle cx="6" cy="7" r="1" fill="currentColor"/><circle cx="6" cy="17" r="1" fill="currentColor"/>' +
            '</svg>' +
            '</div>' +
            '<div class="menu__text">DLNA</div>' +
            '</li>'
        );

        var lastClick = 0;
        button.on('hover:enter click', function () {
            var now = Date.now();
            if (now - lastClick < 400) return;
            lastClick = now;
            openRoot();
        });

        menu.append(button);
    }

    function initSettings() {
        Lampa.Params.select(MODE_KEY, {
            'auto': 'Авто (MP4 прямо / MKV -> 720p WMP)',
            'hd_mp4': 'WMP 720p MP4 AAC (formatID=68)',
            'orig': 'Оригінал (10243)',
            'sd_mp4': 'WMP 480p MP4 AAC (formatID=62)'
        }, 'auto');

        Lampa.Template.add(
            'settings_dlna_http',
            '<div>' +
            '<div class="settings-param selector" data-name="dlna_host_edit" data-static="true"><div class="settings-param__name">Адреса WMP DLNA</div><div class="settings-param__value dlna-host-val"></div><div class="settings-param__descr">IP і порт UPnP на ПК (стандартно http://192.168.1.2:2869)</div></div>' +
            '<div class="settings-param selector" data-name="dlna_uuid_edit" data-static="true"><div class="settings-param__name">WMP UUID</div><div class="settings-param__value dlna-uuid-val"></div><div class="settings-param__descr">Унікальний ID WMP Media Sharing на ПК</div></div>' +
            '<div class="settings-param selector" data-name="' + MODE_KEY + '" data-type="select"><div class="settings-param__name">Режим відтворення</div><div class="settings-param__value"></div></div>' +
            '<div class="settings-param selector" data-name="dlna_test_conn" data-static="true"><div class="settings-param__name">Перевірити WMP DLNA</div><div class="settings-param__descr">Перевіряє GM_xmlhttpRequest і прямий доступ до 2869</div></div>' +
            '</div>'
        );

        Lampa.Settings.listener.follow('open', function (event) {
            if (event.name !== 'dlna_http') return;
            event.body.find('.dlna-host-val').text(wmpHost());
            event.body.find('.dlna-uuid-val').text(wmpUuid());

            event.body.find('[data-name="dlna_host_edit"]').unbind('hover:enter').on('hover:enter', function () {
                Lampa.Input.edit({
                    title: 'Адреса WMP DLNA',
                    value: wmpHost(),
                    free: true,
                    nosave: true
                }, function (val) {
                    var clean = (val || '').trim().replace(/\/+$/, '');
                    if (clean) {
                        Lampa.Storage.set(HOST_KEY, clean);
                        Lampa.Storage.set(CTRL_KEY, '');
                        event.body.find('.dlna-host-val').text(wmpHost());
                    }
                });
            });

            event.body.find('[data-name="dlna_uuid_edit"]').unbind('hover:enter').on('hover:enter', function () {
                Lampa.Input.edit({
                    title: 'WMP UUID',
                    value: wmpUuid(),
                    free: true,
                    nosave: true
                }, function (val) {
                    var clean = (val || '').trim().replace(/^uuid:/i, '');
                    if (clean) {
                        Lampa.Storage.set(UUID_KEY, clean);
                        Lampa.Storage.set(CTRL_KEY, '');
                        event.body.find('.dlna-uuid-val').text(wmpUuid());
                    }
                });
            });

            event.body.find('[data-name="dlna_test_conn"]').unbind('hover:enter').on('hover:enter', function () {
                Lampa.Noty.show('GM_xmlhttpRequest: ' + (hasGmXhr() ? 'є' : 'немає') + ' · Перевіряю ' + wmpHost() + '...');
                discoverControlUrl(function (info) {
                    soapBrowse('15', 0, 10, function (res) {
                        Lampa.Noty.show('OK! ' + info.name + ' · Папок: ' + res.containers.length);
                    }, function (err) {
                        Lampa.Noty.show('Опис OK, Browse помилка: ' + err);
                    });
                }, function (err) {
                    Lampa.Noty.show('Помилка: ' + err);
                });
            });
        });

        function addSettingsFolder() {
            if (!Lampa.Settings.main || !Lampa.Settings.main() || Lampa.Settings.main().render().find('[data-component="dlna_http"]').length) return;
            var field = $(
                '<div class="settings-folder selector" data-component="dlna_http">' +
                '<div class="settings-folder__icon">' +
                '<svg viewBox="0 0 24 24" fill="none" stroke="white" stroke-width="2" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="4" width="20" height="6" rx="2"/><rect x="2" y="14" width="20" height="6" rx="2"/></svg>' +
                '</div>' +
                '<div class="settings-folder__name">DLNA</div>' +
                '</div>'
            );
            Lampa.Settings.main().render().find('[data-component="more"]').after(field);
            Lampa.Settings.main().update();
        }

        if (window.appready) addSettingsFolder();
        else Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') addSettingsFolder();
        });
    }

    function start() {
        Lampa.Component.add('dlna_browser', dlnaComponent);
        addTemplatesAndStyles();
        initSettings();
        if (window.appready) addMenu();
        else Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') addMenu();
        });
    }

    start();
})();
