<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { api, type ListResult } from '@/api/client';
import type { AuditLog } from '@/api/types';

const logs = ref<AuditLog[]>([]);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    const res = await api.get<ListResult<AuditLog>>('/admin/audit-logs');
    logs.value = res.items;
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-title">
      <h2>系统管理 · 操作审计</h2>
      <el-button @click="load"><el-icon><Refresh /></el-icon>&nbsp;刷新</el-button>
    </div>
    <el-alert
      type="info"
      :closable="false"
      style="margin-bottom: 14px"
      title="安全基线（SEC-001）：租户隔离 / 密钥加密存储与脱敏 / 引用检查删除 / 操作审计。生产环境接入 RBAC + 短期签名媒体 URL。"
    />
    <div class="wb-card">
      <el-table v-loading="loading" :data="logs" size="small">
        <el-table-column label="时间" width="100">
          <template #default="{ row }">{{ new Date(row.created_at).toLocaleTimeString('zh-CN') }}</template>
        </el-table-column>
        <el-table-column prop="actor" label="操作人" width="90" />
        <el-table-column prop="action" label="动作" width="150" />
        <el-table-column prop="resource_type" label="资源类型" width="150" />
        <el-table-column label="资源" width="170">
          <template #default="{ row }"><span style="font-family: monospace; font-size: 12px">{{ row.resource_id ?? '—' }}</span></template>
        </el-table-column>
        <el-table-column label="详情" min-width="260">
          <template #default="{ row }">
            <span style="font-size: 12px; color: var(--wb-text-dim)">{{ row.detail ? JSON.stringify(row.detail).slice(0, 120) : '—' }}</span>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </div>
</template>
