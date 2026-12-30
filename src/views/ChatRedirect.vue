<!--
  ChatRedirect —— 旧「对话中心」（/chat）地址的收编跳转：
  对话都回到所属工作区里打开（代码工作区 / 笔记库 / 开发对话）；没有指定会话就去笔记库工作区。
-->
<template>
  <div class="page" style="padding: 24px; color: var(--text-muted); font-size: 13px;">正在打开对话…</div>
</template>

<script setup lang="ts">
import { onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';

const API: any = window.electronAPI;
const route = useRoute();
const router = useRouter();

function isManagedAgent(agent: any): boolean {
  const a = String(agent || '').toLowerCase();
  return a === 'claude' || a === 'dsh';
}

onMounted(async () => {
  const sid = String(route.query.session || '').trim();
  if (!sid) {
    await router.replace({ path: '/project', query: { id: 'notes' } });
    return;
  }
  try {
    const [wsRes, all] = await Promise.all([
      API.project.workspaces().catch(() => null),
      API.chat.getSessions().catch(() => []),
    ]);
    const workspaces: any[] = (wsRes && wsRes.workspaces) || [];
    const row = (all || []).find((x: any) => String(x.session_id) === sid) || null;
    const pid = Number(row?.project_id ?? row?.projectId);
    const isCodeWs = pid > 0 && workspaces.some((w) => Number(w.id) === pid);
    // 受管 Claude Code / DSH 对话：去工作区的开发对话面板（?run=）
    if (isManagedAgent(row?.active_agent)) {
      const query: Record<string, string> = { run: sid };
      if (isCodeWs) query.id = String(pid);
      await router.replace({ path: '/project', query });
      return;
    }
    // 代码工作区问答
    if (isCodeWs) {
      await router.replace({ path: '/project', query: { id: String(pid), chat: sid } });
      return;
    }
    // 其余（笔记库对话 / 已解除登记工作区的旧会话）：进笔记库工作区
    await router.replace({ path: '/project', query: { id: 'notes', chat: sid } });
  } catch {
    await router.replace({ path: '/project', query: { id: 'notes', chat: sid } });
  }
});
</script>
