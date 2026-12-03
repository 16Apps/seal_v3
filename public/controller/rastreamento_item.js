app.controller('rastreamentoItemCtrl', function ($scope, $timeout, uteisService) {

    $scope._regConta = {};
    $scope._regColaborador = {};
    $scope._itens = [];
    $scope._itemId = '';
    $scope._cards = [];
    $scope._carregando = false;
    $scope._erro = '';
    $scope._dataHoraTopo = '';
    $scope._ultimaAtualizacao = '';
    $scope._intervaloSeg = 5;
    $scope._janelaHoras = 2;
    $scope._opcoesJanelaHoras = [2, 6, 12, 24, 48];
    $scope._pausado = false;

    var timerPoll = null;
    var timerRelogio = null;
    var LS_INTERVALO = 'rastreamento_item_intervalo_seg';
    var LS_JANELA = 'rastreamento_item_janela_horas';

    function podeAcessar(colaborador) {
        if (!colaborador) return false;
        if (String(colaborador.perfil || '').toLowerCase() === 'admin') return true;
        var mods = Array.isArray(colaborador.acesso_modulos) ? colaborador.acesso_modulos : [];
        return mods.some(function (m) {
            var v = String(m || '').toLowerCase();
            return v === 'trackingfluxo' || v === 'tracking' || v === 'rastreamento';
        });
    }

    function strId(v) {
        if (v == null) return '';
        if (typeof v === 'object' && v._id) return String(v._id).trim();
        return String(v).trim();
    }

    function parseData(v) {
        if (!v && v !== 0) return null;
        var d = v instanceof Date ? v : new Date(v);
        return isNaN(d.getTime()) ? null : d;
    }

    function labelItem(item) {
        if (!item) return '';
        var cat = item.id_categoria;
        var desc = '';
        if (cat && typeof cat === 'object') {
            desc = String(cat.descricao || '').trim();
        }
        if (!desc) desc = String(item.descricao || '').trim();
        var tag = String(item.tag || '').trim();
        if (desc && tag) return desc + ' · ' + tag;
        return desc || tag || strId(item._id);
    }

    $scope.labelItem = labelItem;

    function etapaVisitada(et) {
        if (!et) return false;
        var st = String(et.status || '').toLowerCase();
        return st !== 'pendente' && st !== 'pulada';
    }

    function normalizarEtapaTimeline(et, ciclo) {
        if (!et || !etapaVisitada(et)) return null;
        var chegada = parseData(et.chegada);
        return {
            numero: et.numero,
            nome: et.nome || ('Etapa ' + (et.numero || '')),
            status: et.status,
            chegada: chegada,
            chegadaLabel: et.chegadaLabel || (chegada ? moment(chegada).format('HH:mm') : '—'),
            permanencia: et.permanencia,
            permanenciaLabel: et.permanenciaLabel || '—',
            alertaPermanencia: !!et.alertaPermanencia,
            maxPermanencia: Number(et.maxPermanencia) || 0,
            transitSeguinte: et.transitSeguinte,
            transitLabel: et.transitLabel || '',
            alertaTransit: !!et.alertaTransit,
            ciclo: ciclo || 1,
            chaveEtapa: String(et.numero || '') + '|' + (chegada ? chegada.getTime() : '') + '|' + String(et.nome || '')
        };
    }

    /** Agrupa docs por item e monta timeline só com etapas visitadas (ordem por chegada). */
    function montarCardsPorItem(docs) {
        var porItem = {};
        (docs || []).forEach(function (doc) {
            if (!doc) return;
            var idItem = strId(doc.id_item) || String(doc.tag || '').trim().toUpperCase();
            if (!idItem) return;
            if (!porItem[idItem]) {
                porItem[idItem] = {
                    id_item: strId(doc.id_item),
                    tag: doc.tag || '',
                    titulo: doc.titulo || doc.tag || '—',
                    sequence: doc.sequence || '',
                    fluxoDescricao: doc.fluxoDescricao || '',
                    docs: [],
                    ultimaLeitura: parseData(doc.ultimaLeitura)
                };
            }
            porItem[idItem].docs.push(doc);
            var ul = parseData(doc.ultimaLeitura);
            if (ul && (!porItem[idItem].ultimaLeitura || ul > porItem[idItem].ultimaLeitura)) {
                porItem[idItem].ultimaLeitura = ul;
            }
            if (doc.sequence && !porItem[idItem].sequence) {
                porItem[idItem].sequence = doc.sequence;
            }
            if (doc.titulo) porItem[idItem].titulo = doc.titulo;
            if (doc.fluxoDescricao) porItem[idItem].fluxoDescricao = doc.fluxoDescricao;
            if (doc.tag) porItem[idItem].tag = doc.tag;
        });

        var cards = Object.keys(porItem).map(function (key) {
            var g = porItem[key];
            var etapas = [];
            (g.docs || []).forEach(function (doc) {
                var ciclo = doc.ciclo || 1;
                (Array.isArray(doc.etapas) ? doc.etapas : []).forEach(function (et) {
                    var n = normalizarEtapaTimeline(et, ciclo);
                    if (n) etapas.push(n);
                });
            });

            etapas.sort(function (a, b) {
                var ta = a.chegada ? a.chegada.getTime() : 0;
                var tb = b.chegada ? b.chegada.getTime() : 0;
                if (ta !== tb) return ta - tb;
                return (Number(a.numero) || 0) - (Number(b.numero) || 0);
            });

            // Recalcula deslocamento visual entre etapas consecutivas na timeline
            for (var i = 0; i < etapas.length - 1; i++) {
                var atual = etapas[i];
                var prox = etapas[i + 1];
                if (atual.chegada && prox.chegada) {
                    var mins = Math.max(0, Math.round((prox.chegada.getTime() - atual.chegada.getTime()) / 60000));
                    if (atual.permanencia != null) {
                        var desloc = Math.max(0, mins - Number(atual.permanencia || 0));
                        atual.transitSeguinte = desloc;
                        atual.transitLabel = desloc + ' min';
                    } else if (!atual.transitLabel || atual.transitLabel === '—') {
                        atual.transitSeguinte = mins;
                        atual.transitLabel = mins + ' min';
                    }
                }
            }

            return {
                chave: key,
                id_item: g.id_item,
                tag: g.tag,
                titulo: g.titulo,
                sequence: g.sequence,
                fluxoDescricao: g.fluxoDescricao,
                ciclos: (g.docs || []).length,
                ultimaLeitura: g.ultimaLeitura,
                etapas: etapas,
                totalEtapas: etapas.length
            };
        }).filter(function (c) {
            return c.etapas && c.etapas.length;
        });

        cards.sort(function (a, b) {
            var ta = a.ultimaLeitura ? a.ultimaLeitura.getTime() : 0;
            var tb = b.ultimaLeitura ? b.ultimaLeitura.getTime() : 0;
            return tb - ta;
        });

        return cards;
    }

    function formatHora(d) {
        var dt = parseData(d);
        return dt ? moment(dt).format('HH:mm') : '—';
    }

    $scope.formatHora = formatHora;

    $scope.classeEtapaNode = function (etapa) {
        var st = etapa && etapa.status;
        if (st === 'aqui') return 'is-aqui';
        if (st === 'ok' || st === 'concluido') return 'is-ok';
        if (st === 'alerta') return 'is-alerta';
        return 'is-ok';
    };

    $scope.classeLinhaTransit = function (et) {
        if (et && et.alertaTransit) return 'is-alerta';
        if (et && et.transitSeguinte != null) return 'is-ok';
        return 'is-ok';
    };

    function atualizarRelogio() {
        $scope._dataHoraTopo = moment().format('dddd, D [de] MMMM · HH:mm:ss');
    }

    function agendarPoll() {
        if (timerPoll) {
            $timeout.cancel(timerPoll);
            timerPoll = null;
        }
        if ($scope._pausado) return;
        var ms = Math.max(2, Number($scope._intervaloSeg) || 5) * 1000;
        timerPoll = $timeout(function () {
            $scope.onAtualizar().finally(function () {
                agendarPoll();
            });
        }, ms);
    }

    $scope.onMudarIntervalo = function () {
        var v = Math.max(2, Math.min(120, Number($scope._intervaloSeg) || 5));
        $scope._intervaloSeg = v;
        try {
            localStorage.setItem(LS_INTERVALO, String(v));
        } catch (e) { /* ignore */ }
        agendarPoll();
    };

    $scope.onTogglePausa = function () {
        $scope._pausado = !$scope._pausado;
        if ($scope._pausado && timerPoll) {
            $timeout.cancel(timerPoll);
            timerPoll = null;
        } else if (!$scope._pausado) {
            $scope.onAtualizar();
            agendarPoll();
        }
    };

    $scope.onMudarItem = function () {
        $scope.onAtualizar();
    };

    $scope.onMudarJanela = function () {
        var n = Number($scope._janelaHoras);
        if ($scope._opcoesJanelaHoras.indexOf(n) < 0) n = 2;
        $scope._janelaHoras = n;
        try {
            localStorage.setItem(LS_JANELA, String(n));
        } catch (e) { /* ignore */ }
        $scope.onAtualizar();
    };

    function csvEscape(v) {
        if (v == null || v === '') return '';
        var s = String(v);
        if (/[;"\n\r]/.test(s)) {
            return '"' + s.replace(/"/g, '""') + '"';
        }
        return s;
    }

    function fmtDataExport(d) {
        var dt = parseData(d);
        return dt ? moment(dt).format('DD/MM/YYYY HH:mm:ss') : '';
    }

    function montarLinhasCsv(cards) {
        var sep = ';';
        var header = [
            'Tag',
            'Descricao',
            'Fluxo',
            'Etapa_Numero',
            'Etapa_Nome',
            'Data_Entrada',
            'Permanencia_Min',
            'Deslocamento_Proxima_Min',
            'Ciclo_Origem'
        ].join(sep);

        var rows = [header];
        (cards || []).forEach(function (card) {
            var etapas = Array.isArray(card.etapas) ? card.etapas : [];
            if (!etapas.length) {
                rows.push([
                    csvEscape(card.tag),
                    csvEscape(card.titulo),
                    csvEscape(card.fluxoDescricao),
                    '', '', '', '', '', ''
                ].join(sep));
                return;
            }
            etapas.forEach(function (et) {
                rows.push([
                    csvEscape(card.tag),
                    csvEscape(card.titulo),
                    csvEscape(card.fluxoDescricao),
                    csvEscape(et.numero),
                    csvEscape(et.nome),
                    csvEscape(fmtDataExport(et.chegada)),
                    csvEscape(et.permanencia != null ? et.permanencia : ''),
                    csvEscape(et.transitSeguinte != null ? et.transitSeguinte : ''),
                    csvEscape(et.ciclo)
                ].join(sep));
            });
        });
        return rows.join('\r\n');
    }

    $scope.onExportarCsv = function () {
        var cards = $scope._cards || [];
        if (!cards.length) {
            if (uteisService && angular.isFunction(uteisService.onToast)) {
                uteisService.onToast('Nenhum dado para exportar.', 'warning', 2500, 'top-end');
            }
            return;
        }

        var csv = '\uFEFF' + montarLinhasCsv(cards);
        var nomeItem = 'item';
        if ($scope._itemId) {
            var it = ($scope._itens || []).find(function (x) {
                return String(x._id) === String($scope._itemId);
            });
            if (it) {
                nomeItem = String(labelItem(it)).replace(/[^\w\-]+/g, '_').slice(0, 40) || 'item';
            }
        }
        var nome = 'rastreamento_item_' + nomeItem + '_' + moment().format('YYYYMMDD_HHmmss') + '.csv';

        var url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        var a = document.createElement('a');
        a.href = url;
        a.download = nome;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        if (uteisService && angular.isFunction(uteisService.onToast)) {
            uteisService.onToast('CSV exportado (' + cards.length + ' item(ns)).', 'success', 2500, 'top-end');
        }
    };

    $scope.onAtualizar = function () {
        if ($scope._carregando) {
            return Promise.resolve();
        }
        var idConta = $scope._regConta && $scope._regConta._id;
        if (!idConta) return Promise.resolve();

        $scope._carregando = true;
        var horas = Number($scope._janelaHoras) || 2;
        var desde = moment().subtract(horas, 'hours').toISOString();
        var limite = horas <= 6 ? 500 : (horas <= 24 ? 1500 : 3000);

        var url = '/_bd?c=trackingrastreamento&id_conta=' + encodeURIComponent(idConta);
        url += '&ultimaLeitura=*gte' + encodeURIComponent(desde);
        url += '&_sort=ultimaLeitura';
        url += '&limit=' + limite;
        if ($scope._itemId) {
            url += '&id_item=' + encodeURIComponent($scope._itemId);
        }

        return uteisService.getBase(url)
            .then(function (res) {
                var docs = Array.isArray(res) ? res : [];
                $scope._cards = montarCardsPorItem(docs);
                $scope._ultimaAtualizacao = moment().format('HH:mm:ss');
                $scope._erro = '';
            })
            .catch(function () {
                $scope._erro = 'Falha ao buscar rastreamento persistido. Tente novamente.';
            })
            .finally(function () {
                $scope._carregando = false;
                $scope.$applyAsync();
            });
    };

    $scope.onCarregarItens = function () {
        var idConta = $scope._regConta && $scope._regConta._id;
        if (!idConta) return Promise.resolve();
        var url = '/_bd?c=item&id_conta=' + encodeURIComponent(idConta)
            + '&status=ativo&pop=id_categoria&_sort=descricao&limit=5000';
        return uteisService.getBase(url)
            .then(function (res) {
                var lista = Array.isArray(res) ? res : [];
                $scope._itens = lista.filter(function (it) {
                    return it && strId(it.id_conta) === strId(idConta);
                });
                if (!$scope._itemId && $scope._itens.length === 1) {
                    $scope._itemId = $scope._itens[0]._id;
                }
            })
            .catch(function () {
                $scope._erro = 'Não foi possível carregar os itens.';
            });
    };

    $scope.$watch('$viewContentLoaded', function () {
        $scope._regConta = uteisService.getCookie('_conta') || {};
        $scope._regConta._logo = '../assets/images/logo_default.fw.png';
        if ($scope._regConta.logo && $scope._regConta.logo.includes('logo_conta') === false) {
            $scope._regConta._logo = uteisService.apiUrl_() + '/image/' + $scope._regConta.logo;
        }
        $scope._regConta = uteisService.normalizarConta($scope._regConta);
        $scope._regColaborador = uteisService.getCookie('_colaborador') || {};

        if (!podeAcessar($scope._regColaborador)) {
            uteisService.onToast('Sem permissão para acessar o rastreamento.', 'error', 3000, 'top-end');
            window.location.href = '/start';
            return;
        }

        try {
            var salvo = parseInt(localStorage.getItem(LS_INTERVALO), 10);
            if (salvo >= 2 && salvo <= 120) $scope._intervaloSeg = salvo;
        } catch (e) { /* ignore */ }

        try {
            var janelaSalva = parseInt(localStorage.getItem(LS_JANELA), 10);
            if ($scope._opcoesJanelaHoras.indexOf(janelaSalva) >= 0) {
                $scope._janelaHoras = janelaSalva;
            }
        } catch (e) { /* ignore */ }

        atualizarRelogio();
        timerRelogio = setInterval(function () {
            $scope.$applyAsync(atualizarRelogio);
        }, 1000);

        $scope.onCarregarItens()
            .then(function () { return $scope.onAtualizar(); })
            .finally(function () {
                agendarPoll();
            });
    });

    $scope.$on('$destroy', function () {
        if (timerPoll) $timeout.cancel(timerPoll);
        if (timerRelogio) clearInterval(timerRelogio);
    });
});
