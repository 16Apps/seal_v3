app.controller('rastreamentoCtrl', function ($scope, $timeout, uteisService) {

    $scope._regConta = {};
    $scope._regColaborador = {};
    $scope._fluxos = [];
    $scope._fluxoId = '';
    $scope._linhas = [];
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
    var LS_INTERVALO = 'rastreamento_intervalo_seg';
    var LS_JANELA = 'rastreamento_janela_horas';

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

    function fluxoAtivo(f) {
        if (!f) return false;
        var a = f.ativo;
        return a === 1 || a === '1' || a === true;
    }

    /** Normaliza doc persistido (TrackingRastreamento) para o template. */
    function docParaLinha(doc) {
        if (!doc) return null;
        var etapas = Array.isArray(doc.etapas) ? doc.etapas : [];
        return {
            tag: doc.tag,
            chave: doc.chave || (doc._id + ''),
            titulo: doc.titulo || doc.tag || '—',
            sequence: doc.sequence || '',
            cliquePdi: doc.cliquePdi || null,
            ciclo: doc.ciclo || 1,
            fluxoDescricao: doc.fluxoDescricao || 'Fluxo',
            id_fluxo: doc.id_fluxo,
            etapas: etapas,
            totalEtapas: doc.totalEtapas != null ? doc.totalEtapas : etapas.length,
            visitadas: doc.visitadas || 0,
            pct: doc.pct || 0,
            ultimaLeitura: parseData(doc.ultimaLeitura),
            ultimaLeituraLabel: doc.ultimaLeituraLabel || '',
            statusGeral: doc.statusGeral || '',
            etapaAtualIdx: doc.etapaAtualIdx,
            temDesvio: !!doc.temDesvio,
            aberto: !!doc.aberto,
            encerrado_ausencia: !!doc.encerrado_ausencia
        };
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
        if (st === 'pulada') return 'is-pulada';
        return 'is-pendente';
    };

    $scope.classeTransit = function (etapa) {
        if (etapa && etapa.alertaTransit) return 'is-alerta';
        if (etapa && etapa.transitSeguinte != null) return 'is-ok';
        return '';
    };

    $scope.estiloGridEtapas = function (linha) {
        var n = linha && linha.etapas ? linha.etapas.length : 0;
        if (!n) return {};
        return { gridTemplateColumns: 'repeat(' + n + ', minmax(0, 1fr))' };
    };

    $scope.classeLinhaTransit = function (et, linha, idx) {
        if (et && et.alertaTransit) return 'is-alerta';
        if (et && et.transitSeguinte != null) return 'is-ok';
        var prox = linha && linha.etapas && linha.etapas[idx + 1];
        if (prox && prox.status === 'pendente' && !et.transitSeguinte) return 'is-pendente';
        return '';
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

    $scope.onMudarFluxo = function () {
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

    function montarLinhasCsv(linhas) {
        var sep = ';';
        var header = [
            'Tag',
            'Descricao',
            'Ciclo',
            'Fluxo',
            'Sequenciamento',
            'Clique_PDI',
            'Etapa_Numero',
            'Etapa_Nome',
            'Status_Etapa',
            'Data_Entrada',
            'Permanencia_Min',
            'Deslocamento_Proxima_Min',
            'Alerta_Permanencia',
            'Alerta_Deslocamento',
            'Status_Geral'
        ].join(sep);

        var rows = [header];
        (linhas || []).forEach(function (linha) {
            var etapas = Array.isArray(linha.etapas) ? linha.etapas : [];
            if (!etapas.length) {
                rows.push([
                    csvEscape(linha.tag),
                    csvEscape(linha.titulo),
                    csvEscape(linha.ciclo),
                    csvEscape(linha.fluxoDescricao),
                    csvEscape(linha.sequence),
                    csvEscape(linha.cliquePdi && linha.cliquePdi.label),
                    '',
                    '',
                    '',
                    '',
                    '',
                    '',
                    '',
                    '',
                    csvEscape(linha.statusGeral)
                ].join(sep));
                return;
            }
            etapas.forEach(function (et) {
                rows.push([
                    csvEscape(linha.tag),
                    csvEscape(linha.titulo),
                    csvEscape(linha.ciclo),
                    csvEscape(linha.fluxoDescricao),
                    csvEscape(linha.sequence || (et.cliquePdi && et.cliquePdi.sequence) || ''),
                    csvEscape(
                        (et.cliquePdi && et.cliquePdi.label) ||
                        (linha.cliquePdi && linha.cliquePdi.label) ||
                        ''
                    ),
                    csvEscape(et.numero),
                    csvEscape(et.nome),
                    csvEscape(et.status),
                    csvEscape(fmtDataExport(et.chegada)),
                    csvEscape(et.permanencia != null ? et.permanencia : ''),
                    csvEscape(et.transitSeguinte != null ? et.transitSeguinte : ''),
                    csvEscape(et.alertaPermanencia ? 'SIM' : 'NAO'),
                    csvEscape(et.alertaTransit ? 'SIM' : 'NAO'),
                    csvEscape(linha.statusGeral)
                ].join(sep));
            });
        });
        return rows.join('\r\n');
    }

    $scope.onExportarCsv = function () {
        var linhas = $scope._linhas || [];
        if (!linhas.length) {
            if (uteisService && angular.isFunction(uteisService.onToast)) {
                uteisService.onToast('Nenhum dado para exportar.', 'warning', 2500, 'top-end');
            }
            return;
        }

        var csv = '\uFEFF' + montarLinhasCsv(linhas);
        var nomeFluxo = 'fluxo';
        if ($scope._fluxoId) {
            var f = ($scope._fluxos || []).find(function (x) {
                return String(x._id) === String($scope._fluxoId);
            });
            if (f && f.descricao) {
                nomeFluxo = String(f.descricao).replace(/[^\w\-]+/g, '_').slice(0, 40);
            }
        }
        var nome = 'rastreamento_' + nomeFluxo + '_' + moment().format('YYYYMMDD_HHmmss') + '.csv';

        var url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
        var a = document.createElement('a');
        a.href = url;
        a.download = nome;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        if (uteisService && angular.isFunction(uteisService.onToast)) {
            uteisService.onToast('CSV exportado (' + linhas.length + ' tag(s)).', 'success', 2500, 'top-end');
        }
    };

    /** Visualização: lê snapshots gerados em /_bd/tracking (TrackingRastreamento). */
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
        if ($scope._fluxoId) {
            url += '&id_fluxo=' + encodeURIComponent($scope._fluxoId);
        }

        return uteisService.getBase(url)
            .then(function (res) {
                var docs = Array.isArray(res) ? res : [];
                $scope._linhas = docs.map(docParaLinha).filter(Boolean);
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

    $scope.onCarregarFluxos = function () {
        var idConta = $scope._regConta && $scope._regConta._id;
        if (!idConta) return Promise.resolve();
        var url = '/_bd?c=trackingfluxo&id_conta=' + encodeURIComponent(idConta) + '&_sort=descricao';
        return uteisService.getBase(url)
            .then(function (res) {
                $scope._fluxos = (Array.isArray(res) ? res : []).filter(fluxoAtivo);
                if (!$scope._fluxoId && $scope._fluxos.length === 1) {
                    $scope._fluxoId = $scope._fluxos[0]._id;
                }
            })
            .catch(function () {
                $scope._erro = 'Não foi possível carregar os fluxos de tracking.';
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

        $scope.onCarregarFluxos()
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
