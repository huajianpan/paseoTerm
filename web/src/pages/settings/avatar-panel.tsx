import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, Block, Button, Flexbox, Text } from "@lobehub/ui";
import { ConfirmAction, HelpTip } from "@/components/form-tools";
import { Feedback } from "@/components/page-tools";
import { useAction, useResource } from "@/hooks/use-resource";
import { api } from "@/lib/api";
import { CHAT_AVATARS_PATH, type ChatAvatars } from "@/lib/chat";
import { compressImage } from "@/lib/chat-attachments";

type AvatarData = { avatars: ChatAvatars };

export function AvatarPanel() {
  const { t } = useTranslation();
  const resource = useResource<AvatarData>(CHAT_AVATARS_PATH);
  const action = useAction();
  const [resetting, setResetting] = useState<{ role: keyof ChatAvatars; label: string }>();
  const userPicker = useRef<HTMLInputElement>(null);
  const cloudPicker = useRef<HTMLInputElement>(null);
  const choices = [
    { role: "user", label: "用户头像", fallback: "U", picker: userPicker },
    { role: "cloud", label: "云端头像", fallback: t("云"), picker: cloudPicker },
  ] as const;

  async function saveAvatar(role: keyof ChatAvatars, file: File | null) {
    let image: string | null = null;
    if (file) {
      if (file.size > 10 * 1024 * 1024) throw new Error(t("头像原图最多 10 MiB"));
      const compressed = await compressImage(file, { quality: 80, edge: 128 });
      if (compressed.size > 24 * 1024) throw new Error(t("压缩后的头像最多 24 KiB"));
      image = `data:${compressed.mime};base64,${compressed.contentB64}`;
    }
    const result = await api<AvatarData>(CHAT_AVATARS_PATH, "PATCH", { role, image });
    resource.setData(result);
  }

  function save(role: keyof ChatAvatars, file: File | null) {
    void action.perform(() => saveAvatar(role, file), t("已保存"));
  }

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={16}>
        <Flexbox horizontal align="center" gap={6}>
          <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("聊天头像")}</Text>
          <HelpTip label={t("聊天头像")} help={t("用户和云端角色在聊天消息中显示的头像。")} />
        </Flexbox>
        {choices.map(({ role, label, fallback, picker }) => {
          const avatar = resource.data?.avatars[role];
          return (
            <Flexbox horizontal align="center" gap={10} key={role} style={{ flexWrap: "wrap" }}>
              <Avatar avatar={avatar ? <img src={avatar} alt="" style={{ display: "block", width: "100%", height: "100%", objectFit: "cover" }} /> : fallback} size={40} alt={t(label)} />
              <Text strong style={{ minWidth: 88 }}>{t(label)}</Text>
              <input ref={picker} hidden type="file" accept="image/*" onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) save(role, file);
              }} />
              <Button htmlType="button" size="small" variant="outline" disabled={action.busy || resource.loading} onClick={() => picker.current?.click()}>{t("上传图片")}</Button>
              {avatar && <Button htmlType="button" size="small" variant="ghost" disabled={action.busy} onClick={() => setResetting({ role, label })}>{t("恢复默认")}</Button>}
            </Flexbox>
          );
        })}
        <Feedback inline error={resource.error || undefined} />
        <Feedback error={action.error || undefined} message={action.message} />
      </Flexbox>
      {resetting && (
        <ConfirmAction
          title={t("恢复默认头像")}
          description={t("确定将「{{label}}」恢复为默认头像吗？", { label: t(resetting.label) })}
          label={t("恢复默认")}
          onClose={() => setResetting(undefined)}
          action={async () => {
            await saveAvatar(resetting.role, null);
            action.setMessage(t("已恢复默认头像"));
          }}
        />
      )}
    </Block>
  );
}
