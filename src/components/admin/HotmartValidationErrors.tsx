import { useEffect, useState } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { AlertCircle, RefreshCw, Eye } from 'lucide-react';
import { toast } from 'sonner';
import { format } from 'date-fns';
import { debugLog } from '@/utils/debugLogger';
import { logger } from '@/lib/logger';

interface ValidationError {
  user_id: string;
  encrypted_email: string; // Criptografado - não exibir
  phone: string;
  validation_status: string;
  error_message: string;
  error_details: unknown;
  last_check: string;
  expires_at: string;
  product_name: string | null;
}

export const HotmartValidationErrors = () => {
  const [errors, setErrors] = useState<ValidationError[]>([]);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState<string | null>(null);

  useEffect(() => {
    loadErrors();
  }, []);

  const loadErrors = async () => {
    try {
      // OTIMIZAÇÃO: LIMIT para não carregar centenas de erros de uma vez
      const { data, error } = await supabase
        .from('hotmart_validation_cache')
        .select('*')
        .neq('validation_status', 'success')
        .order('last_check', { ascending: false })
        .limit(50); // Limite de 50 erros mais recentes

      if (error) throw error;
      setErrors(data || []);
    } catch (error) {
      logger.error('Error loading validation errors:', error);
      toast.error('Erro ao carregar erros de validação');
    } finally {
      setLoading(false);
    }
  };

  const handleRetry = async (userId: string) => {
    setRetrying(userId);

    try {
      // Buscar email do perfil do usuário para revalidar
      const { data: profile } = await supabase
        .from('profiles')
        .select('email')
        .eq('id', userId)
        .single();

      if (!profile?.email) {
        toast.error('Email não encontrado no perfil');
        return;
      }

      const { data, error } = await supabase.functions.invoke('validate-hotmart-access', {
        body: {
          user_id: userId,
          email: profile.email,
        },
      });

      if (error) throw error;

      toast.success(
        data?.validationStatus === 'success'
          ? '✅ Validação bem-sucedida!'
          : '⚠️ Ainda com erro, verifique detalhes'
      );

      await loadErrors();
    } catch (error) {
      toast.error('Erro ao revalidar');
    } finally {
      setRetrying(null);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'error':
        return <Badge variant="destructive">Erro</Badge>;
      case 'timeout':
        return <Badge variant="destructive">Timeout</Badge>;
      case 'pending':
        return <Badge variant="secondary">Pendente</Badge>;
      default:
        return <Badge variant="default">{status}</Badge>;
    }
  };

  if (loading) {
    return (
      <Card className="bg-white border-4 border-black">
        <CardContent className="p-6">
          <div className="h-40 animate-pulse bg-[#e5e5e5] rounded" />
        </CardContent>
      </Card>
    );
  }

  if (errors.length === 0) {
    return (
      <Card className="bg-white border-4 border-black shadow-brutal">
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="flex items-center gap-2 text-[#0a0a0a] font-black uppercase">
              <AlertCircle className="w-5 h-5 text-green-500" />
              Validações Hotmart
            </CardTitle>
          </div>
        </CardHeader>
        <CardContent>
          <p className="text-[#666666] font-bold">✅ Nenhum erro de validação no momento!</p>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="bg-card border-brutal shadow-brutal">
      <CardHeader>
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2 text-foreground flex-wrap font-black uppercase tracking-wide">
            <AlertCircle className="w-5 h-5 text-accent" />
            <span className="text-sm md:text-base">Erros Hotmart</span>
            <Badge variant="destructive" className="border-brutal font-bold">
              {errors.length}
            </Badge>
          </CardTitle>
        </div>
      </CardHeader>
      <CardContent>
        {/* Desktop: Tabela */}
        <div className="hidden md:block">
          <Table>
            <TableHeader>
              <TableRow className="border-[#2a2a2a]">
                <TableHead className="text-[#a0a0a0]">Telefone</TableHead>
                <TableHead className="text-[#a0a0a0]">Status</TableHead>
                <TableHead className="text-[#a0a0a0]">Produto</TableHead>
                <TableHead className="text-[#a0a0a0]">Erro</TableHead>
                <TableHead className="text-[#a0a0a0]">Última Tentativa</TableHead>
                <TableHead className="text-[#a0a0a0]">Ações</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {errors.map(error => (
                <TableRow key={error.user_id} className="border-[#2a2a2a]">
                  <TableCell className="text-white">{error.phone || 'N/A'}</TableCell>
                  <TableCell>{getStatusBadge(error.validation_status)}</TableCell>
                  <TableCell className="text-[#a0a0a0]">{error.product_name || 'N/A'}</TableCell>
                  <TableCell className="text-white max-w-xs truncate">
                    {error.error_message || 'Sem mensagem'}
                  </TableCell>
                  <TableCell className="text-[#a0a0a0]">
                    {format(new Date(error.last_check), 'dd/MM/yyyy HH:mm')}
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => handleRetry(error.user_id)}
                        disabled={retrying === error.user_id}
                      >
                        {retrying === error.user_id ? (
                          <RefreshCw className="w-4 h-4 animate-spin" />
                        ) : (
                          <RefreshCw className="w-4 h-4" />
                        )}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          debugLog('Error details:', error.error_details);
                          toast.info('Detalhes no console', {
                            description: 'Verifique o console do navegador',
                          });
                        }}
                      >
                        <Eye className="w-4 h-4" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        {/* Mobile: Cards Ultra-Compactos */}
        <div className="md:hidden space-y-2">
          {errors.map(error => (
            <Card key={error.user_id} className="bg-[#0a0a0a] border-[#2a2a2a]">
              <CardContent className="p-3">
                {/* Linha 1: Telefone + Status */}
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="font-semibold text-white text-sm">{error.phone}</span>
                  {getStatusBadge(error.validation_status)}
                </div>

                {/* Linha 2: Produto */}
                {error.product_name && (
                  <div className="mb-2">
                    <Badge variant="outline" className="text-[10px] px-1.5 py-0">
                      {error.product_name}
                    </Badge>
                  </div>
                )}

                {/* Linha 3: Erro (se existir, compacto) */}
                {error.error_message && (
                  <div className="text-[10px] text-red-400 bg-[#1a1a1a] p-1.5 rounded mb-2 line-clamp-2">
                    {error.error_message}
                  </div>
                )}

                {/* Linha 4: Última tentativa + Ações */}
                <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#2a2a2a]">
                  <span className="text-[10px] text-[#666]">
                    {format(new Date(error.last_check), 'dd/MM HH:mm')}
                  </span>

                  <div className="flex gap-1">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => handleRetry(error.user_id)}
                      disabled={retrying === error.user_id}
                      className="text-[#f59e0b] hover:bg-[#f59e0b]/10 h-7 w-7 p-0"
                      title="Retentar validação"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${retrying === error.user_id ? 'animate-spin' : ''}`}
                      />
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        debugLog('Error details:', error.error_details);
                        toast.info('Detalhes no console');
                      }}
                      className="text-[#667eea] hover:bg-[#667eea]/10 h-7 w-7 p-0"
                      title="Ver detalhes"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </CardContent>
    </Card>
  );
};
