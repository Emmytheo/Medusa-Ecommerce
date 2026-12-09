import React from "react";
import { useAdminPublishableApiKeys } from "medusa-react";
import { StepContentProps } from "../../../../widgets/onboarding-flow/onboarding-flow";
import { Button, CodeBlock, Text } from "@medusajs/ui";

const ProductDetailDefault = ({ onNext, isComplete, data }: StepContentProps) => {
  const { publishable_api_keys: keys, isLoading } = useAdminPublishableApiKeys({
    offset: 0,
    limit: 1,
  });
  const api_key = keys?.[0]?.id || "pk_afriomarkets_storefront";
  return (
    <div>
      <div className="flex flex-col gap-2">
        <Text>On this page, you can view your product's details and edit them.</Text>
        <Text>
          You can preview your product via the Afriomarkets Store API using the
          cURL snippet below.
        </Text>
      </div>
      <div>
        {!isLoading && (
          <CodeBlock
            snippets={[
              {
                label: "cURL",
                language: "bash",
                code: `curl "https://eke.afriomarkets.com/store/products/${data?.product_id}" -H "x-publishable-key: ${api_key}"`,
              },
            ]}
            className="my-6"
          >
            <CodeBlock.Header />
            <CodeBlock.Body />
          </CodeBlock>
        )}
      </div>
      <div className="flex gap-2">
        <a
          href={`https://eke.afriomarkets.com/store/products/${data?.product_id}`}
          target="_blank"
          rel="noreferrer"
        >
          <Button variant="secondary" size="base">
            Open preview in browser
          </Button>
        </a>
        {!isComplete && (
          <Button variant="primary" size="base" onClick={() => onNext()}>
            Next step
          </Button>
        )}
      </div>
    </div>
  );
};

export default ProductDetailDefault;
