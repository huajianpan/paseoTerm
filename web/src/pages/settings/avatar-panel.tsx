import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Avatar, Block, Button, Flexbox, Text } from "@lobehub/ui";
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
  const userPicker = useRef<HTMLInputElement>(null);
  const cloudPicker = useRef<HTMLInputElement>(null);
  const choices = [
    { role: "user", label: "用户头像", fallback: "U", picker: userPicker },
    { role: "cloud", label: "云端头像", fallback: "云", picker: cloudPicker },
  ] as const;

  function save(role: keyof ChatAvatars, file: File | null) {
    void action.perform(async () => {
      let image: string | null = null;
      if (file) {
        if (file.size > 10 * 1024 * 1024) throw new Error(t("头像原图最多 10 MiB"));
        const compressed = await compressImage(file, { quality: 80, edge: 128 });
        if (compressed.size > 24 * 1024) throw new Error(t("压缩后的头像最多 24 KiB"));
        image = `data:${compressed.mime};base64,${compressed.contentB64}`;
      }
      const result = await api<AvatarData>(CHAT_AVATARS_PATH, "PATCH", { role, image });
      resource.setData(result);
    }, t("已保存"));
  }

  return (
    <Block variant="outlined" padding={16}>
      <Flexbox gap={16}>
        <Flexbox gap={4}>
          <Text as="h3" fontSize={14} strong style={{ margin: 0 }}>{t("聊天头像")}</Text>
          <Text type="secondary" fontSize={13}>{t("用户和云端角色在聊天消息中显示的头像。")}</Text>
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
              {avatar && <Button htmlType="button" size="small" variant="ghost" disabled={action.busy} onClick={() => save(role, null)}>{t("恢复默认")}</Button>}
            </Flexbox>
          );
        })}
        <Feedback inline error={resource.error || undefined} />
        <Feedback error={action.error || undefined} message={action.message} />
      </Flexbox>
    </Block>
  );
}
